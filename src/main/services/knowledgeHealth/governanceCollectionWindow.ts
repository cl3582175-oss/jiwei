import type { GovernanceItem, SourceRef } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { HealthReadContext } from './readContext'
import type { DuplicateReadEngine } from './duplicateReadEngine'
import type { GovernanceWindow } from './governanceGraphWindow'
import { selectedHealthRowsIn, unknown } from './readModels'
import { rootKey } from './readContext'

export interface GovernanceCollectionReaders {
  duplicate?: Pick<DuplicateReadEngine, 'members' | 'history'>
  conflict?: (id: string) => {
    refs: SourceRef[]
    version: number
    semanticVersion: number
    humanReview: { semanticVersion: number; conclusion: string } | null
  }
  gap?: (id: string) => {
    refs: SourceRef[]
    version: number
    question: string
    observations: { runId: string }[]
    status: Extract<GovernanceItem, { type: 'gaps' }>['status']
  }
}
/** One bounded raw-owner window. Main and registered readers supply the same
 * domain algorithms; an absent read owner remains unavailable, not empty data. */
export function readGovernanceCollectionWindow(
  context: HealthReadContext,
  input: HealthInput<'governanceView'>,
  actor: string,
  offset: number,
  readers: GovernanceCollectionReaders,
  probeOnly = false
): GovernanceWindow {
  if (input.kind === 'graph_layers' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('INVALID_INPUT')
  if (
    (input.kind === 'duplicates' && !readers.duplicate) ||
    (input.kind === 'conflicts' && !readers.conflict) ||
    (input.kind === 'gaps' && !readers.gap)
  )
    throw new Error('UNSUPPORTED')
  if (probeOnly) return { records: [], nextOffset: null, state: 'complete', synchronization: 'current', reasonCode: null }
  const db = context.connection,
    selected = new Set(selectedHealthRowsIn(context, input.filters).map((row) => rootKey(row.ref))),
    accepts = (refs: SourceRef[]) => refs.some((ref) => selected.has(rootKey(ref))),
    meaningfulFilters = Object.values(input.filters).some((value) =>
      Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false && value !== ''
    ),
    table =
      input.kind === 'duplicates'
        ? 'similarity_group_bindings'
        : input.kind === 'conflicts'
          ? 'semantic_review_bindings'
          : 'knowledge_gap_candidates',
    size = input.pageSize ?? 50,
    rows = db
      .prepare(
        `SELECT id FROM ${table} WHERE actor=?${input.kind === 'conflicts' ? ' AND conflict_group_id IS NOT NULL' : ''} ORDER BY created_at,id LIMIT ? OFFSET ?`
      )
      .all(actor, size + 1, offset) as { id: string }[],
    records: GovernanceWindow['records'] = [],
    reasons = new Set<string>()
  let inspected = 0,
    responseBytes = 0,
    synchronization: GovernanceWindow['synchronization'] = 'current'
  for (const row of rows.slice(0, size)) {
    let item: GovernanceItem | null = null
    try {
      if (input.kind === 'duplicates') {
        const members = readers.duplicate!.members({ groupId: row.id, pageSize: 100 }),
          history = readers.duplicate!.history({ groupId: row.id, pageSize: 1 }),
          refs = [...new Map(members.members.map((member) => [rootKey(member.unit.selection.ref), member.unit.selection.ref])).values()],
          review = history.events[0]?.review
        if (members.page.nextCursor || members.version !== history.version) throw new Error('STALE_INPUT')
        if (accepts(refs))
          item = {
            type: 'duplicates',
            id: row.id,
            version: members.version,
            refs,
            similarity: unknown('PAIRWISE_SIMILARITY_NOT_MEASURED'),
            decision: review?.decision ?? 'unreviewed'
          }
      } else if (input.kind === 'conflicts') {
        const view = readers.conflict!(row.id)
        if (accepts(view.refs)) {
          item = {
            type: 'conflicts',
            id: row.id,
            version: view.version,
            refs: view.refs,
            machineSuggestion: null,
            humanConclusion: view.humanReview?.conclusion ?? null
          }
          if (view.humanReview && view.humanReview.semanticVersion !== view.semanticVersion) synchronization = 'stale'
        }
      } else {
        const view = readers.gap!(row.id)
        if (!meaningfulFilters || accepts(view.refs))
          item = {
            type: 'gaps',
            id: row.id,
            version: view.version,
            topic: view.question,
            queryRefs: [...new Set(view.observations.map((value) => value.runId))],
            coverage: unknown('KNOWLEDGE_GAP_COVERAGE_NOT_MEASURED'),
            status: view.status
          }
      }
    } catch (cause) {
      if (cause instanceof Error && ['STALE_INPUT', 'PERMISSION_CHANGED', 'RESOURCE_LIMIT'].includes(cause.message)) throw cause
      reasons.add('GOVERNANCE_ITEM_UNAVAILABLE')
    }
    if (item) {
      const bytes = Buffer.byteLength(JSON.stringify(item))
      if (responseBytes + bytes > 1024 * 1024 - 8192) {
        if (!records.length) throw new Error('RESOURCE_LIMIT')
        reasons.add('GOVERNANCE_RESPONSE_LIMIT')
        break
      }
      responseBytes += bytes
      records.push({ item, afterOffset: offset + inspected + 1 })
    }
    inspected++
  }
  return {
    records,
    nextOffset: rows.length > inspected ? offset + inspected : null,
    state: reasons.size ? 'partial' : 'complete',
    synchronization,
    reasonCode: reasons.values().next().value ?? null
  }
}
