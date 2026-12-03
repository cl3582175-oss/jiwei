import type { Capabilities, ParsedArgs } from '@shared/capabilities'
import { readQuery } from '../../db/readQuery'
import { setImmediate } from 'node:timers/promises'
import { createLookupReadSession, createRequestReadSession, type ReadSessionInput } from './requestReadSession'
import { currentRepresentationVault } from './requestReader'
import type { OpenedRepresentationVault } from './representationStore'
import { requireKnowledgeSearchResult, retrieve } from './retrieve'

type KnowledgeSearchArgs = ParsedArgs<Capabilities['knowledge']['search']>

export async function searchKnowledge(...args: KnowledgeSearchArgs) {
  const opened = currentRepresentationVault()
  try {
    return await searchInVault(opened, ...args)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'KNOWLEDGE_READ_CHANGED') throw error
    const current = currentRepresentationVault()
    if (current.connection !== opened.connection || current.vaultId !== opened.vaultId) throw error
    // Start a fresh admission after the old attempt has released its reader.
    return searchInVault(current, ...args)
  }
}

async function searchInVault(opened: OpenedRepresentationVault, ...[query, scope, limit, filters]: KnowledgeSearchArgs) {
  const input: ReadSessionInput = {
    requestedHardScope:
      scope.type === 'all'
        ? null
        : scope.type === 'none'
          ? []
          : [
              ...scope.notes.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'note' as const, entityId })),
              ...scope.sources.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'source' as const, entityId }))
            ],
    conversationId: null,
    purpose: 'semantic_judgment',
    sink: { type: 'local' },
    queryEmbeddingSink: null,
    constraints: [],
    currentSupplements: []
  }
  const queryInput = { text: query }
  const reader =
    process.type === 'browser'
      ? await createLookupReadSession(opened, input, queryInput)
      : createRequestReadSession(opened, input, { query: queryInput, reuseStableCorpus: true })
  try {
    if (process.type === 'browser') await setImmediate()
    const result = await retrieve(query, scope, limit, filters, null, undefined, { readSession: reader, includeFollowingPassages: true })
    reader.assertCurrent()
    const response = requireKnowledgeSearchResult(result)
    // A reader segment must match the selected text. An immutable source
    // location can open passages that span multiple reader segments.
    const matchingSegment = readQuery(
      opened.connection,
      `SELECT segment.id FROM source_segments segment JOIN sources source ON source.id=segment.source_id
       WHERE source.id=? AND source.asset_id=? AND source.deleted_at IS NULL AND segment.text=? LIMIT 2`
    )
    const hits = response.hits.map((hit) => {
      const { evidence } = hit
      if (
        hit.parentType !== 'source' ||
        hit.locator ||
        !hit.text ||
        evidence?.bindingKind !== 'durable_manifest' ||
        !evidence.textRange ||
        !evidence.nativeRefs.length ||
        evidence.nativeRefs.some(({ view }) => view !== 'original' && view !== 'machine')
      )
        return hit
      const exactLocation = evidence.nativeRefs.some(
        ({ location }) => location.kind === 'text' && location.precision === 'exact' && location.validationStatus === 'verified'
      )
      if (hit.ownerId && !exactLocation) return hit
      const matches = matchingSegment.all(hit.parentId, evidence.nativeRefs[0].sourceSnapshotHash, hit.text) as { id: string }[]
      const ownerId = matches.length === 1 ? matches[0].id : (matches.find(({ id }) => id === hit.ownerId)?.id ?? '')
      return ownerId === hit.ownerId ? hit : { ...hit, ownerId }
    })
    return { ...response, hits }
  } finally {
    reader.release()
  }
}
