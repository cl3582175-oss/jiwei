import { unmeasuredSourceCapabilities } from '@shared/formats'
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import type {
  HealthFilters,
  HealthSourceDetail,
  HealthSourceRow,
  SourceStatus,
  SourceRef,
  Measured,
  HealthSummary,
  JobHandle
} from '@shared/knowledgeHealth'
import { readQuery } from '../../db/readQuery'
import { visibleReadRoot, rootKey, type HealthReadContext } from './readContext'
import { readProcessingFactsIn } from './processingHistory'
import { sourceIssuesIn } from './issueRead'
export const known = (value: number, unit: string): Measured<number> => ({ state: 'known', value, unit })
export const unknown = (reasonCode: string): Measured<number> => ({ state: 'unknown', value: null, reasonCode })
export const statuses: SourceStatus[] = [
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
]
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const metadataStamp = (items: ReturnType<HealthReadContext['access']['listMetadata']>['items']) =>
  digest(
    items
      .map((item) => ({ key: rootKey(item.rootRef), title: item.title, aiExcluded: item.aiExcluded, private: item.private }))
      .sort((a, b) => a.key.localeCompare(b.key))
  )

/** One synchronous read snapshot, never a retained grant or body cache. The
 * metadata owner authorizes every root afresh before the callback. Repeated
 * status/issue reads use those same rows rather than reopening the registry and
 * filesystem for each field. Nothing can use the scoped reader after return. */
export function readHealthMetadataSnapshot<T>(context: HealthReadContext, read: (snapshot: HealthReadContext) => T): T {
  // A caller-owned outer snapshot would mask the final external privacy read.
  if (context.connection.inTransaction) throw new Error('STALE_INPUT')
  const initial = context.access.policyStamp(),
    metadata = new Map<string, ReturnType<HealthReadContext['access']['listMetadata']>['items'][number]>()
  let live = true,
    observedMetadata: string | undefined
  const assertLive = () => {
    if (!live) throw new Error('STALE_INPUT')
  }
  try {
    const value = context.connection.transaction(() => {
      const items = context.access.listMetadata().items.filter((item) => !item.private)
      observedMetadata = metadataStamp(items)
      for (const item of items) metadata.set(rootKey(item.rootRef), item)
      const snapshot: HealthReadContext = {
        ...context,
        access: {
          policyStamp: () => {
            assertLive()
            return context.access.policyStamp()
          },
          listMetadata: (conversationId) => {
            assertLive()
            if (conversationId) throw new Error('READ_ONLY_SCOPE')
            return { items: [...metadata.values()], count: metadata.size }
          },
          visibleMetadata: (ref, conversationId) => {
            assertLive()
            if (conversationId) throw new Error('READ_ONLY_SCOPE')
            return metadata.get(rootKey(ref)) ?? null
          },
          storedReadScope: (request, revisionId) => {
            assertLive()
            if (request.conversationId) throw new Error('READ_ONLY_SCOPE')
            return context.access.storedReadScope(request, revisionId)
          }
        }
      }
      const result = read(snapshot)
      if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('HEALTH_READ_REQUIRES_SYNC')
      return result
    })()
    // End the SQLite snapshot before re-reading the actual metadata owner.
    // Proposal/released-origin privacy can change without a policy/source epoch.
    const currentMetadata = metadataStamp(context.access.listMetadata().items.filter((item) => !item.private))
    const current = context.access.policyStamp()
    if (currentMetadata !== observedMetadata || current.epoch !== initial.epoch || current.connectionId !== initial.connectionId)
      throw new Error('STALE_INPUT')
    return value
  } finally {
    live = false
    metadata.clear()
  }
}

/** Count physical entries selected for the current source revision. */
function selectedLexicalCoverage(connection: HealthReadContext['connection'], ref?: SourceRef) {
  return readQuery(
    connection,
    `SELECT e.root_type,e.root_id,r.id AS revision_id,COUNT(*) AS enabled_count,
      SUM(CASE WHEN c.availability='available' AND c.body_payload_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM lexical_index_entries l
        JOIN manifest_lexical_members ml ON ml.lexical_entry_id=l.id AND ml.manifest_id=a.manifest_id
        JOIN lexical_index_catalog lc ON lc.id=l.lexical_index_id AND lc.state='ready'
        JOIN rag_lexical_fts f ON f.rowid=l.fts_rowid
        WHERE l.chunk_revision_id=c.id AND l.state='ready'
          AND lc.schema_hash=catalog.schema_hash AND l.serialization_version=catalog.serialization_version
      ) THEN 1 ELSE 0 END) AS indexed_count
      FROM active_index a
      JOIN index_manifests m ON m.id=a.manifest_id AND m.state='active'
      JOIN lexical_index_catalog catalog ON catalog.id=m.lexical_index_id AND catalog.state='ready'
      JOIN index_manifest_entries e ON e.manifest_id=m.id
      JOIN representation_revisions r ON r.id=e.revision_id AND r.availability='available'
      JOIN source_input_epochs se ON se.root_type=e.root_type AND se.root_id=e.root_id AND se.epoch=r.source_epoch
      JOIN retrieval_chunk_revisions c ON c.revision_id=r.id AND c.enabled=1
      WHERE a.key='retrieval' ${ref ? 'AND e.root_type=? AND e.root_id=?' : ''}
        AND EXISTS (SELECT 1 FROM parser_artifacts p
          WHERE p.revision_id=r.id AND p.availability='available' AND p.source_ir_payload_id IS NOT NULL)
      GROUP BY e.root_type,e.root_id,r.id
      HAVING indexed_count>0 ORDER BY e.root_type,e.root_id`
  ).all(...(ref ? [ref.entityType, ref.entityId] : [])) as {
    root_type: string
    root_id: string
    revision_id: string
    enabled_count: number
    indexed_count: number
  }[]
}

type LexicalCoverageRow = ReturnType<typeof selectedLexicalCoverage>[number]

export function sourceRowIn(
  context: HealthReadContext,
  ref: SourceRef,
  conversationId?: string,
  includeLexicalReadiness = false,
  coverageFor?: (ref: SourceRef) => LexicalCoverageRow | undefined
): HealthSourceRow & { createdAt: number; origin: string; lexicalReadiness?: HealthSourceDetail['lexicalReadiness'] } {
  const { connection, visible } = visibleReadRoot(context, ref, conversationId)
  const metadata = readQuery(
    connection,
    ref.entityType === 'source'
      ? 'SELECT kind,original_name,url,created_at FROM sources WHERE id=?'
      : "SELECT 'note' AS kind,NULL AS original_name,NULL AS url,created_at FROM notes WHERE id=?"
  ).get(ref.entityId) as { kind: string; original_name: string | null; url: string | null; created_at: number }
  const latest = readQuery(
    connection,
    'SELECT id,checked_at,result_state FROM health_checks WHERE root_type=? AND root_id=? ORDER BY rowid DESC LIMIT 1'
  ).get(ref.entityType, ref.entityId) as { id: string; checked_at: number; result_state: string } | undefined
  const observations = latest
    ? (connection.prepare('SELECT metric,value,reason_code FROM health_observations WHERE check_id=? ORDER BY rowid').all(latest.id) as {
        metric: string
        value: number | null
        reason_code: string | null
      }[])
    : []
  // A check row records an attempt, not a complete issue count. In particular,
  // the completion receipt's value=1 means partial, never one measured issue.
  const unavailableObservation = observations.find((observation) =>
    observation.metric === 'check_completed' ? observation.value !== 0 : observation.value === null
  )
  const measured = observations.some((observation) =>
    observation.metric === 'check_completed' ? observation.value === 0 : observation.value !== null
  )
  const issueCount = !latest
    ? unknown('NOT_CHECKED')
    : unavailableObservation || !measured
      ? unknown(unavailableObservation?.reason_code ?? 'CHECK_INCOMPLETE')
      : known(sourceIssuesIn(context, ref, conversationId).length, 'issue')
  const stages = readProcessingFactsIn(context, ref, conversationId)
  const lastByStage = new Map(stages.map((fact) => [fact.stage, fact]))
  const facts = [...lastByStage.values()]
  const processingStatus = (['failed', 'running', 'paused', 'queued'] as const).find((state) => facts.some((f) => f.status === state))
  let status: SourceStatus = processingStatus ?? (latest?.result_state === 'partial' ? 'partial' : 'unknown')
  let lexicalReadiness: HealthSourceDetail['lexicalReadiness']
  if ((status === 'unknown' || includeLexicalReadiness) && !visible.private && !visible.aiExcluded) {
    const current = coverageFor ? coverageFor(ref) : selectedLexicalCoverage(connection, ref)[0]
    if (
      current &&
      context.access.storedReadScope(
        { rootRef: ref, purpose: 'semantic_judgment', sink: { type: 'local' }, conversationId: conversationId ?? null },
        current.revision_id
      )
    )
      lexicalReadiness = current.indexed_count === current.enabled_count ? 'ready' : 'partial'
  }
  if (status === 'unknown' && lexicalReadiness) status = lexicalReadiness
  return {
    ref,
    title: visible.title,
    format: metadata.original_name ? extname(metadata.original_name).slice(1).toLowerCase() || metadata.kind : metadata.kind,
    sourceKind: metadata.kind,
    privacy: visible.private
      ? (context.privateClass?.(ref, conversationId) ?? 'private_attachment')
      : visible.aiExcluded
        ? 'ai_excluded'
        : 'ai_allowed',
    capabilities: unmeasuredSourceCapabilities(),
    stages,
    status,
    ...(includeLexicalReadiness && lexicalReadiness ? { lexicalReadiness } : {}),
    issueCount,
    checkedAt: latest ? known(latest.checked_at, 'ms') : unknown('NOT_CHECKED'),
    createdAt: metadata.created_at,
    origin: ref.entityType === 'note' ? 'native' : metadata.url ? 'capture' : 'import'
  }
}
export function healthSourceMatches(
  context: HealthReadContext,
  row: HealthSourceRow & { createdAt: number; origin: string },
  filters: HealthFilters,
  conversationId?: string
): boolean {
  return (
    (!filters.format?.length || filters.format.includes(row.format)) &&
    (!filters.sourceKind?.length || filters.sourceKind.some((k) => k === row.sourceKind)) &&
    (!filters.origin?.length || filters.origin.some((o) => o === row.origin)) &&
    (!filters.status?.length || filters.status.includes(row.status)) &&
    (!filters.privacy?.length || filters.privacy.includes(row.privacy)) &&
    (filters.from === undefined || row.createdAt >= filters.from) &&
    (filters.to === undefined || row.createdAt <= filters.to) &&
    (!filters.search || !!row.title?.toLocaleLowerCase().includes(filters.search.toLocaleLowerCase())) &&
    (!filters.unresolvedOnly || sourceIssuesIn(context, row.ref, conversationId).some((i) => i.resolution !== 'resolved'))
  )
}

export function selectedHealthRowsIn(context: HealthReadContext, filters: HealthFilters): HealthSourceRow[] {
  // Authorization precedes both totals and pagination.
  const { connection } = context
  const search = connection.inTransaction ? filters.search?.toLocaleLowerCase() : undefined
  const selected = context.access
    .listMetadata()
    .items.filter((m) => !m.private && (!search || !!m.title?.toLocaleLowerCase().includes(search)))
  let coverage: Map<string, LexicalCoverageRow> | undefined
  // Broad listings share counts from the current SQLite snapshot. Narrow title
  // searches keep the lookup limited to authorized matches.
  const coverageFor =
    connection.inTransaction && !search && selected.length > 1
      ? (ref: SourceRef) => {
          coverage ??= new Map(selectedLexicalCoverage(connection).map((row) => [JSON.stringify([row.root_type, row.root_id]), row]))
          return coverage.get(JSON.stringify([ref.entityType, ref.entityId]))
        }
      : undefined
  return selected
    .map((m) => sourceRowIn(context, m.rootRef, undefined, false, coverageFor))
    .filter((row) => healthSourceMatches(context, row, filters))
    .sort((a, b) => rootKey(a.ref).localeCompare(rootKey(b.ref)))
    .map(({ createdAt: _createdAt, origin: _origin, ...row }) => row)
}
export function stateStampIn(context: HealthReadContext) {
  const { connection, access } = context
  // Safe metadata only, including causal processing facts that determine status membership.
  return digest([
    access.policyStamp().epoch,
    // Re-evaluate the actual metadata owner: proposal/released-origin changes can
    // revoke a note without changing its source or policy epoch. Retain only a digest.
    access.listMetadata().items.map((item) => [item.rootRef, item.title, item.aiExcluded, item.private]),
    connection.prepare('SELECT root_type,root_id,epoch FROM source_input_epochs ORDER BY root_type,root_id').all(),
    connection
      .prepare('SELECT id,title,kind,space,ai_excluded,original_name,url,created_at,updated_at,deleted_at FROM sources ORDER BY id')
      .all(),
    connection.prepare('SELECT id,title,ai_excluded,created_at,updated_at,deleted_at FROM notes ORDER BY id').all(),
    connection.prepare('SELECT rowid,root_type,root_id,job_id,attempt,stage,status FROM processing_stage_events ORDER BY rowid').all(),
    connection.prepare('SELECT id FROM health_checks ORDER BY rowid').all(),
    connection.prepare('SELECT id,check_id,metric,value,reason_code FROM health_observations ORDER BY rowid').all(),
    connection.prepare('SELECT key,manifest_id,sequence FROM active_index ORDER BY key').all(),
    selectedLexicalCoverage(connection),
    connection
      .prepare('SELECT manifest_id,root_type,root_id,revision_id FROM index_manifest_entries ORDER BY manifest_id,root_type,root_id')
      .all(),
    connection.prepare('SELECT id,version,resolution,deleted_at FROM health_issues ORDER BY id').all()
  ])
}

/** The same measured aggregation for active and registered read-only contexts. */
export function summarizeHealthRows(
  vaultId: string,
  rows: HealthSourceRow[],
  tasks: JobHandle[],
  tasksAvailability?: Measured<number>
): HealthSummary['vaults'][number] {
  return {
    vaultId,
    sourceCounts: statuses.map((status) => ({ status, count: known(rows.filter((r) => r.status === status).length, 'source') })),
    formatCounts: [...new Set(rows.map((row) => row.format))].sort().map((format) => ({
      format,
      count: known(rows.filter((row) => row.format === format).length, 'source')
    })),
    issueCount: rows.some((r) => r.issueCount.state !== 'known')
      ? unknown('NOT_ALL_CHECKED')
      : known(
          rows.reduce((sum, r) => sum + (r.issueCount.value ?? 0), 0),
          'issue'
        ),
    checkedAt:
      !rows.length || rows.some((r) => r.checkedAt.state !== 'known')
        ? unknown('NOT_ALL_CHECKED')
        : known(Math.min(...rows.map((r) => r.checkedAt.value!)), 'ms'),
    tasks,
    ...(tasksAvailability ? { tasksAvailability } : {})
  }
}
