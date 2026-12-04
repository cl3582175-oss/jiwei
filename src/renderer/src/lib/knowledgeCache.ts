import type { QueryClient } from '@tanstack/react-query'
import { preservesSavedRevision } from '@shared/knowledgeHealth'
import type { JiweiEvents } from '@shared/types'

/** Restricted data must disappear now, not survive as stale/placeholder data
 * during a refetch. Cancellation also prevents a late response restoring it. */
export function subscribeKnowledgeCache(
  client: QueryClient,
  events: { on<K extends keyof JiweiEvents>(event: K, cb: (payload: JiweiEvents[K]) => void): () => void },
  lifecycle?: { onInvalidated: () => void; onHealthChange?: () => void }
): () => void {
  const groups = new Set([
    'knowledgeHealth',
    'knowledge-search',
    'embedding',
    'retrieval',
    'projectSources',
    'source-readiness',
    'conversation-attachments',
    'attachment-message',
    'attachment-mention',
    'attachment-space',
    'attachment-count'
  ])
  const isSourceIndex = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === 'source' && query.queryKey[2] === 'index'
  const isHealthForm = (query: { queryKey: readonly unknown[] }) =>
    query.queryKey[0] === 'knowledgeHealth' &&
    ['parsing', 'run', 'gate-context', 'judge-study', 'evaluation-report', 'claims', 'answer'].includes(String(query.queryKey[2]))
  const isGovernanceRead = (query: { queryKey: readonly unknown[] }) =>
    query.queryKey[0] === 'knowledgeHealth' && ['lineage', 'history'].includes(String(query.queryKey[2]))
  const isGraphRead = (query: { queryKey: readonly unknown[] }) =>
    query.queryKey[0] === 'knowledgeHealth' &&
    ['graph-quality', 'graph-quality-node', 'graph-quality-lineage'].includes(String(query.queryKey[2]))
  const isHealthData = (query: { queryKey: readonly unknown[] }) =>
    (query.queryKey[0] === 'knowledgeHealth' &&
      query.queryKey[1] !== 'graph-owner' &&
      !isHealthForm(query) &&
      !isGraphRead(query) &&
      !isGovernanceRead(query)) ||
    isSourceIndex(query)
  const isSearchData = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === 'knowledge-search'
  let subscribed = true
  const coalescedRefresh = (predicate: (query: { queryKey: readonly unknown[] }) => boolean) => {
    let refreshing = false,
      dirty = false
    return async () => {
      dirty = true
      if (refreshing) return
      refreshing = true
      try {
        const reads = client.getQueryCache().findAll({ predicate, type: 'active', fetchStatus: 'fetching' })
        await Promise.allSettled(reads.map((query) => query.promise))
        // Let the active read finish and coalesce commits into a fresh authorized read.
        while (subscribed && dirty) {
          dirty = false
          await client.invalidateQueries({ predicate }, { cancelRefetch: false })
        }
      } finally {
        refreshing = false
      }
    }
  }
  const refreshGraph = coalescedRefresh(isGraphRead),
    refreshGovernance = coalescedRefresh(isGovernanceRead),
    refreshHealth = coalescedRefresh(isHealthData),
    refreshSearch = coalescedRefresh(isSearchData)
  const stops = [
    events.on('knowledge:invalidated', () => {
      lifecycle?.onInvalidated()
      const filter = {
        predicate: (query: { queryKey: readonly unknown[] }) => groups.has(String(query.queryKey[0])) || isSourceIndex(query)
      }
      // Reset clears mounted observers and silently aborts the previous read.
      // A separate non-silent cancel can overwrite the replacement's status.
      void client.resetQueries(filter)
    })
  ]
  for (const event of ['knowledgeHealth:changed', 'jobs:changed', 'sources:changed', 'notes:changed'] as const)
    stops.push(
      events.on(event, (payload) => {
        lifecycle?.onHealthChange?.()
        const kind = event === 'knowledgeHealth:changed' && payload && 'kind' in payload ? payload.kind : undefined
        const retainGovernance = event === 'jobs:changed' || preservesSavedRevision(kind)
        const retainGraph = event === 'jobs:changed' || event === 'knowledgeHealth:changed'
        // Status and source notifications are frequent during a check. Keep the
        // authorized list visible and coalesce the refresh instead of resetting
        // every observer to an empty loading state.
        void refreshHealth()
        if (event !== 'jobs:changed') void refreshSearch()
        if (!retainGraph) void refreshGraph()
        if (!retainGovernance) void refreshGovernance()
        // A harmless job/review notification must not unmount a user's form.
        // Source authority changes still take the immediate reset path above;
        // every write independently checks source/version/permission in main.
        void client.invalidateQueries({ predicate: isHealthForm })
        // Queue progress alone does not change the graph projection.
        if (event === 'knowledgeHealth:changed' && kind !== 'trend') void refreshGraph()
        if (kind === 'ingest_publication') void refreshGovernance()
      })
    )
  return () => {
    subscribed = false
    stops.forEach((stop) => stop())
  }
}
