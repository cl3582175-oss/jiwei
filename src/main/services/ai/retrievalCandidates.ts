import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { SourceRef } from '@shared/ragCore'
import { payloadScopeKey } from '../../db/derivedPayloads'
import { selectedPhysicalIndex } from '../../db/vectorIndexes'
import { knowledgeConnectionIdentity } from '../../db/knowledgeConnection'
import { canRetryRetrievalRead, readRetrievalDataStamp } from '../../db/representationMetadata'
import { LEXICAL_LIMITS, queryLexicalCandidates, type LexicalCandidateQuery, type LexicalCandidateRow } from './lexicalQuery'
import type { LexicalSearchRequest } from '../../../worker/lexical'
import type { SimilarityMatch, SimilaritySearchRequest } from '../../../worker/similarity'
import type { SimilarityInput } from './similarityInput'
import { createKnowledgeAccess, type KnowledgeAccess } from '../knowledgeHealth/access'
import { withRegisteredKnowledgeRead } from '../knowledgeHealth/vault'
import { assertOwnedReadSession, readLookupLexicalSnapshot, type RequestReadSession } from './requestReadSession'
import {
  readEvidenceText,
  readEvidenceChunkGroups,
  readEvidenceChunksInWorker,
  readAnnotationEvidence,
  type EvidenceCandidateView
} from './evidenceReader'
import { assertEmbeddingSpace, type EmbeddingSpace } from './embeddingProfile'
import type { ChatScope } from '@shared/schemas'
import type { RecordingFilters } from '@shared/lens'
import type { RerankerLease } from './rerank'
import { exactFacets, ftsTerms, ftsExpression, planShortTerms } from '../../lib/fts'
import { exactLexicalMatch, normalizeLexical, type ExactFacet } from '../../lib/lexical'
import { vecBuffer } from './indexer'
import { traceDigest, type RetrievalTrace, type RetrievalTraceInput, type RetrievalTraceSink } from './retrievalTrace'

export const RETRIEVAL = { ...LEXICAL_LIMITS, VEC_CANDIDATES: 40 } as const
const lexicalSnapshots = new WeakMap<Database.Database, { stamp: string; id: string }>()
type LexicalOptions = {
  window?: number
  includeExact?: boolean
  exactFacets?: readonly ExactFacet[]
  facetIds?: readonly string[]
  traceQueryIndex?: number
}
export interface RetrievalOptions {
  readSession?: RequestReadSession
  /** Main-only diagnostic destination; never serialized by an IPC caller. */
  traceSink?: RetrievalTraceSink
  signal?: AbortSignal
  /** Cooperative vector-channel budget, including model I/O and scoped KNN. */
  vectorTimeoutMs?: number
  /** Main-only monotonic overall deadline, including work before vector I/O. */
  deadline?: number
  /** A main-owned, admitted local runtime/calibration lease; never renderer data. */
  reranker?: RerankerLease
  /** Within the owned selected domain, reserve an independent project budget before channel truncation. */
  priorityIds?: { notes: string[]; sources: string[] }
  sourceIds?: string[]
  notesOnly?: boolean
  cornellOnly?: boolean
  includeNotes?: boolean
  /** A query-derived subset of the already authorized session, never a grant. */
  queryRoots?: readonly SourceRef[]
  /** Main-only supplemental work within this immutable QueryPlan/scope. */
  focusFacetIds?: readonly string[]
  /** Keep already matched section text with an exact title in the local search list. */
  includeFollowingPassages?: boolean
}
export type CandidateKey = string
export interface LexicalFacetCandidates extends ExactFacet {
  state: 'searched' | 'partial' | 'unhandled'
  budget: number
  candidateCount: number | null
  truncated: boolean
  candidateKeys: string[]
}
export interface VectorHits {
  metric?: string
  keys: CandidateKey[]
  dist: Map<CandidateKey, number>
  qv: number[] | null
}
const unique = (keys: string[], limit: number): string[] => [...new Set(keys)].slice(0, limit)
export const noVectors = (): VectorHits => ({ keys: [], dist: new Map(), qv: null })
/** Selected-request candidates. Remaining non-session callers are migrated
 * separately; a supplied owned reader never enters the mutable legacy channels. */
export function selectedCandidates(
  session: RequestReadSession,
  _scope: ChatScope,
  filters: RecordingFilters,
  opts: RetrievalOptions & { trace?: RetrievalTrace }
) {
  assertOwnedReadSession(session)
  if (opts.trace && opts.trace.receipt().requestId !== session.requestId) throw new Error('TRACE_REQUEST_OWNER_MISMATCH')
  if (filters.personId || filters.from || filters.to) throw new Error('RETRIEVAL_CONSTRAINT_PROVENANCE_UNKNOWN')
  const durable = session.durable
  // Admit stored metadata once for this candidate owner, only when needed.
  // The access service still checks the live vault and permissions on every read.
  let access: KnowledgeAccess | undefined
  const durableAccess = (): KnowledgeAccess => {
    if (!durable) throw new Error('RETRIEVAL_NOT_READY')
    return (access ??= createKnowledgeAccess(durable.connection, session.vaultId))
  }
  const cornellNotes = opts.cornellOnly
    ? new Set(
        (
          session.connection.prepare("SELECT id FROM notes WHERE kind='cornell' AND deleted_at IS NULL AND ai_excluded=0").all() as {
            id: string
          }[]
        ).map(({ id }) => id)
      )
    : null
  const allowedRoot = (root: SourceRef): boolean => {
    if (opts.queryRoots && !opts.queryRoots.some((candidate) => JSON.stringify(candidate) === JSON.stringify(root))) return false
    if (cornellNotes && (root.entityType !== 'note' || !cornellNotes.has(root.entityId))) return false
    if (root.entityType === 'source' && (opts.notesOnly || (opts.sourceIds !== undefined && !opts.sourceIds.includes(root.entityId))))
      return false
    if (root.entityType === 'note' && (Object.values(filters).some(Boolean) || (opts.sourceIds !== undefined && !opts.includeNotes)))
      return false
    if (filters.scene || filters.seriesId) {
      if (!durable) throw new Error('TRANSIENT_CONSTRAINT_UNSUPPORTED')
      const rows = durable.connection
        .prepare(
          `SELECT r.scene,r.series_id,s.id live_series FROM recordings r
        LEFT JOIN series s ON s.id=r.series_id AND s.deleted_at IS NULL WHERE r.source_id=? AND r.deleted_at IS NULL`
        )
        .all(root.entityId) as { scene: string; series_id: string | null; live_series: string | null }[]
      if (rows.length > 1) throw new Error('RECORDING_ASSOCIATION_AMBIGUOUS')
      const row = rows[0]
      if (!row || (filters.scene && row.scene !== filters.scene) || (filters.seriesId && row.live_series !== filters.seriesId)) return false
    }
    return true
  }
  const pendingEmptyRoots = new Set(
    session.unavailable.filter((input) => input.reasonCode === 'RETRIEVAL_NOT_READY').map((input) => JSON.stringify(input.rootRef))
  )
  const roots = session.bindings.filter(
    (binding) => allowedRoot(binding.rootRef) && !pendingEmptyRoots.has(JSON.stringify(binding.rootRef))
  )
  const rootKeys = new Set(roots.map((b) => JSON.stringify(b.rootRef)))
  const candidateScopeHash = opts.trace ? traceDigest(JSON.stringify([...rootKeys].sort())) : ''
  const emit = (event: RetrievalTraceInput, started: number, measuredDuration?: number) => {
    opts.trace?.emit(event, measuredDuration ?? Math.max(0, performance.now() - started))
    if (opts.trace) assertOwnedReadSession(session)
  }
  const requestedPriority = new Set([
    ...(opts.priorityIds?.notes ?? []).map((id) => 'note:' + id),
    ...(opts.priorityIds?.sources ?? []).map((id) => 'source:' + id)
  ])
  // These are a subset of already authorized bindings after tool narrowing,
  // never a union of caller IDs into the selected request's authority.
  const priorityRootKeys = new Set(
    roots
      .filter((binding) => requestedPriority.has(binding.rootRef.entityType + ':' + binding.rootRef.entityId))
      .map((binding) => JSON.stringify(binding.rootRef))
  )
  const priorityScopeHash = opts.trace ? traceDigest(JSON.stringify([...priorityRootKeys].sort())) : ''
  const inPriority = (root: SourceRef) => priorityRootKeys.has(JSON.stringify(root))
  const revisions = new Set(roots.flatMap((binding) => (binding.kind === 'durable_manifest' ? [binding.revisionId] : [])))
  const members = durable?.scope.members.filter((member) => revisions.has(member.revisionId)) ?? []
  const memberMap = new Map<string, (typeof members)[number]>()
  let lexicalInputCount = 0,
    unindexedMembers = 0,
    unvectorizedMembers = 0
  for (const member of members) {
    memberMap.set('chunk:' + member.chunkRevisionId, member)
    lexicalInputCount += member.lexicalEntryIds.length
    if (member.vectorEntries.length === 0) {
      unvectorizedMembers++
      if (!member.lexicalEntryIds.length) unindexedMembers++
    }
  }
  const views = new Map<string, EvidenceCandidateView>()
  const unitIndexes = new Map<string, Map<string, EvidenceCandidateView['units'][number]>>()
  const view = (root: SourceRef): EvidenceCandidateView => {
    const key = JSON.stringify(root)
    let found = views.get(key)
    if (!found) {
      const started = opts.trace ? performance.now() : 0
      try {
        found = readEvidenceText(session, root)
        views.set(key, found)
        unitIndexes.set(key, new Map(found.units.map((unit) => [unit.identity.id, unit])))
        if (opts.trace) {
          const unavailable = found.units.filter((unit) => unit.text === null).length
          emit(
            {
              stage: 'read',
              status: unavailable ? 'partial' : 'completed',
              data: {
                operation: 'source_view',
                candidateScopeHash,
                rootRef: root,
                versionId: found.binding.kind === 'durable_manifest' ? found.binding.revisionId : found.binding.snapshotId,
                requestedKeys: null,
                returnedKeys: null,
                unavailableKeys: null,
                returnedUnitCount: found.units.length - unavailable,
                unavailableUnitCount: unavailable,
                reasonCodes: unavailable ? ['SELECTED_BODY_PARTIAL'] : []
              }
            },
            started
          )
        }
      } catch (error) {
        opts.trace?.emit(
          {
            stage: 'read',
            status: 'failed',
            data: {
              operation: 'source_view',
              candidateScopeHash,
              rootRef: root,
              requestedKeys: null,
              returnedKeys: null,
              unavailableKeys: null,
              reasonCodes: ['SELECTED_VIEW_READ_FAILED']
            }
          },
          Math.max(0, performance.now() - started)
        )
        throw error
      }
    }
    return found
  }
  const transient = roots
    .filter((b) => b.kind === 'transient_snapshot')
    .flatMap((binding) => {
      const selected = view(binding.rootRef)
      return [selected, readAnnotationEvidence(session, binding.rootRef)].flatMap((view) =>
        view.units.map((unit) => ({
          key: `snapshot:${binding.snapshotId}:${unit.identity.kind}:${unit.identity.id}`,
          view,
          unit
        }))
      )
    })
  for (const binding of session.annotationBindings.filter((binding) => allowedRoot(binding.rootRef))) {
    const view = readAnnotationEvidence(session, binding.rootRef)
    transient.push(
      ...view.units.map((unit) => ({ key: `snapshot:${binding.snapshotId}:${unit.identity.kind}:${unit.identity.id}`, view, unit }))
    )
  }
  const hydrationGroups = (keys: string[]) => {
    assertOwnedReadSession(session)
    const pending = new Map<string, { root: SourceRef; chunks: Set<string> }>()
    for (const key of keys) {
      const member = memberMap.get(key)
      if (!member) continue
      const rootKey = JSON.stringify(member.rootRef)
      if (unitIndexes.get(rootKey)?.has(member.unitId)) continue
      const group = pending.get(rootKey) ?? { root: member.rootRef, chunks: new Set<string>() }
      group.chunks.add(member.chunkRevisionId)
      pending.set(rootKey, group)
    }
    const groups = [...pending.values()].map(({ root, chunks }) => ({ root, chunkIds: [...chunks] }))
    return groups
  }
  const finishHydration = (keys: string[], selectedViews: readonly EvidenceCandidateView[], started: number) => {
    for (const selected of selectedViews) {
      const rootKey = JSON.stringify(selected.rootRef),
        units = unitIndexes.get(rootKey) ?? new Map<string, EvidenceCandidateView['units'][number]>()
      for (const unit of selected.units) units.set(unit.identity.id, unit)
      unitIndexes.set(rootKey, units)
      views.set(rootKey, { ...selected, units: [...units.values()].sort((a, b) => a.ordinal - b.ordinal) })
    }
    const hydrated = keys
      .flatMap((key) => {
        const member = memberMap.get(key)
        if (member) {
          const selected = views.get(JSON.stringify(member.rootRef))!,
            unit = unitIndexes.get(JSON.stringify(member.rootRef))!.get(member.unitId)
          return unit ? [{ key, view: selected, unit }] : []
        }
        const captured = transient.find((item) => item.key === key)
        return captured ? [captured] : []
      })
      // A title match can lead to a structural unit with no text range to
      // cite. Typed cell fields can still carry evidence without display text.
      .filter(
        ({ unit }) => unit.projectionRole !== 'navigation' && unit.text !== null && (unit.text.trim() || unit.nativeCellFields?.length)
      )
    // Recheck the owner at disclosure, including reused units.
    assertOwnedReadSession(session)
    if (opts.trace) {
      const returned = new Set(hydrated.map((row) => row.key)),
        unavailable = keys.filter((key) => !returned.has(key))
      emit(
        {
          stage: 'read',
          status: unavailable.length ? 'partial' : 'completed',
          data: {
            operation: 'hydrate',
            candidateScopeHash,
            requestedKeys: keys,
            returnedKeys: hydrated.map((row) => row.key),
            unavailableKeys: unavailable,
            reasonCodes: unavailable.length ? ['SELECTED_BODY_UNAVAILABLE'] : []
          }
        },
        started
      )
    }
    return hydrated
  }
  const failHydration = (keys: string[], started: number, error: unknown): never => {
    opts.trace?.emit(
      {
        stage: 'read',
        status: 'failed',
        data: {
          operation: 'hydrate',
          candidateScopeHash,
          requestedKeys: keys,
          returnedKeys: null,
          unavailableKeys: null,
          reasonCodes: ['SELECTED_BODY_READ_FAILED']
        }
      },
      Math.max(0, performance.now() - started)
    )
    throw error
  }
  const hydrate = (keys: string[]) => {
    const started = opts.trace ? performance.now() : 0
    try {
      const groups = hydrationGroups(keys)
      return finishHydration(keys, groups.length ? readEvidenceChunkGroups(session, groups) : [], started)
    } catch (error) {
      return failHydration(keys, started, error)
    }
  }
  const hydrateInWorker = async (keys: string[], signal?: AbortSignal, retryDeadline?: number) => {
    const started = opts.trace ? performance.now() : 0
    try {
      const groups = hydrationGroups(keys)
      return finishHydration(keys, groups.length ? await readEvidenceChunksInWorker(session, groups, signal, retryDeadline) : [], started)
    } catch (error) {
      return failHydration(keys, started, error)
    }
  }
  const lexicalScopes = new Map<boolean, { proof: ReadonlyMap<string, string>; json: string }>()
  let lookupTitles: { proof: ReadonlyMap<string, string>; values: Map<(typeof roots)[number], string> } | undefined
  const authorizedRevisions = (priorityOnly: boolean, admitted: ReadonlyMap<string, string> | null): string => {
    if (!durable) throw new Error('RETRIEVAL_NOT_READY')
    const cached = lexicalScopes.get(priorityOnly)
    if (admitted && cached?.proof === admitted) return cached.json
    if (!admitted) durable.assertCurrent()
    const { conversationId, purpose, sink } = durable.context,
      access = durableAccess()
    const revisions = durable.scope.roots
      .filter((r) => rootKeys.has(JSON.stringify(r.rootRef)) && (!priorityOnly || inPriority(r.rootRef)))
      .map((r) => {
        if (admitted) {
          const scope = admitted.get(r.revisionId)
          if (!scope) throw new Error('STORED_INPUT_UNAUTHORIZED')
          return { revision: r.revisionId, scope }
        }
        const granted = access.storedReadScope(
          {
            rootRef: r.rootRef,
            conversationId,
            purpose,
            sink
          },
          r.revisionId
        )
        if (!granted) throw new Error('STORED_INPUT_UNAUTHORIZED')
        return { revision: r.revisionId, scope: payloadScopeKey(granted) }
      })
    const json = JSON.stringify(revisions)
    if (admitted) lexicalScopes.set(priorityOnly, { proof: admitted, json })
    return json
  }
  const lexicalDomain = (
    query: string,
    priorityOnly: boolean,
    { window = 0, includeExact = true, exactFacets: plannedFacets, facetIds = [], traceQueryIndex: queryIndex }: LexicalOptions
  ) => {
    const started = opts.trace ? performance.now() : 0
    assertOwnedReadSession(session)
    const keyword: string[] = [],
      short: string[] = [],
      title: string[] = [],
      reasonCodes: string[] = []
    const keywordScores = opts.trace ? new Map<string, number>() : undefined,
      titleScores = opts.trace ? new Map<string, number>() : undefined,
      exactOverflow = opts.trace ? new Map<string, string[]>() : undefined
    const facets: LexicalFacetCandidates[] = (includeExact ? (plannedFacets ?? exactFacets(query)) : []).map((facet, index) => ({
      ...facet,
      state: index < RETRIEVAL.MAX_EXACT_FACETS ? 'searched' : 'unhandled',
      budget: index < RETRIEVAL.MAX_EXACT_FACETS ? RETRIEVAL.EXACT_CANDIDATES : 0,
      candidateCount: index < RETRIEVAL.MAX_EXACT_FACETS ? 0 : null,
      truncated: false,
      candidateKeys: []
    }))
    const shortPlan = planShortTerms(query, Infinity)
    const shortOffset = window * 6
    const activeFacets = facets.filter((facet) => facet.state !== 'unhandled'),
      keywordTerms = ftsTerms(query).slice(window * 40, (window + 1) * 40),
      fq = ftsExpression(keywordTerms),
      shorts = shortPlan.terms.slice(shortOffset, shortOffset + 6),
      directShorts = shorts.slice(0, Math.max(0, shortPlan.directCount - shortOffset)),
      shortScores = new Map<string, number>(),
      headingTerms = [...new Set([...keywordTerms, ...activeFacets.map((f) => f.normalized), ...directShorts])],
      shortScore = (text: string, terms: string[]): number =>
        terms.reduce((n, term) => n + text.split(term).length - 1, 0) / Math.max(24, [...text].length),
      routedRevisions: { id: string; score: number }[] = [],
      routedNative = new Map<string, number>(),
      normalizedQuery = normalizeLexical(query),
      titleAccess = durable ? durableAccess() : null,
      conversationId = durable?.context.conversationId
    // A source title routes to a bounded set of readable anchors.
    const routeTitles = (admitted: ReturnType<typeof readLookupLexicalSnapshot>) => {
      if (window !== 0) return
      if (admitted && lookupTitles?.proof !== admitted.scopes) lookupTitles = { proof: admitted.scopes, values: new Map() }
      const cache = admitted ? lookupTitles?.values : undefined
      for (const binding of roots) {
        if (priorityOnly && !inPriority(binding.rootRef)) continue
        const stored = binding.kind === 'durable_manifest' ? cache : undefined
        let titleText =
          binding.kind === 'durable_manifest' ? (admitted?.normalizedTitle?.(binding.rootRef) ?? stored?.get(binding)) : undefined
        if (titleText === undefined) {
          const metadata = titleAccess?.visibleMetadata(binding.rootRef, conversationId)
          // Transient views were captured above, before this read boundary.
          const sourceTitle =
            metadata?.title ?? (binding.kind === 'transient_snapshot' ? views.get(JSON.stringify(binding.rootRef))!.title : '')
          titleText = normalizeLexical(sourceTitle)
          stored?.set(binding, titleText)
        }
        if (!titleText || !normalizedQuery.includes(titleText)) continue
        if (binding.kind === 'durable_manifest') routedRevisions.push({ id: binding.revisionId, score: titleText.length })
        else routedNative.set(JSON.stringify(binding.rootRef), titleText.length)
      }
    }
    const prepare = (): LexicalCandidateQuery | null => {
      const admitted = durable ? readLookupLexicalSnapshot(session) : null
      routeTitles(admitted)
      if (!durable) return null
      const { manifestId, lexicalBinding } = durable.context
      return {
        manifestId,
        serializationVersion: lexicalBinding.serializationVersion,
        scopesJson: authorizedRevisions(priorityOnly, admitted?.scopes ?? null),
        inputCount: lexicalInputCount,
        expression: fq,
        headingTerms,
        exactTerms: activeFacets.map((facet) => normalizeLexical(facet.normalized)),
        shortTerms: shorts,
        directShortTermCount: directShorts.length,
        titleRoutes: routedRevisions
      }
    }
    const finish = (rows: readonly LexicalCandidateRow[]) => {
      for (const row of rows) {
        const key = 'chunk:' + row.id
        if (row.channel === 'invalid') reasonCodes.push(row.id)
        else if (row.channel === 'exact') {
          const facet = activeFacets[row.facet!]
          if (row.score > facet.budget) {
            facet.truncated = true
            if (exactOverflow) exactOverflow.set(facet.normalized, [...(exactOverflow.get(facet.normalized) ?? []), key])
          } else facet.candidateKeys.push(key)
        } else if (row.channel === 'keyword') {
          keyword.push(key)
          keywordScores?.set(key, row.score)
        } else if (row.channel === 'title') {
          title.push(key)
          titleScores?.set(key, row.score)
        } else if (row.channel === 'short') {
          short.push(key)
          shortScores.set(key, row.score)
        }
      }
      const routedCounts = new Map<string, number>()
      for (const item of transient) {
        if (priorityOnly && !inPriority(item.view.rootRef)) continue
        const text = normalizeLexical([item.unit.heading, item.unit.text ?? ''].filter(Boolean).join('\n'))
        const root = JSON.stringify(item.view.rootRef),
          routeScore = routedNative.get(root),
          routes = routedCounts.get(root) ?? 0
        if (routeScore && routes < RETRIEVAL.TITLE_ROUTE_PER_SOURCE && item.unit.text?.trim()) {
          title.push(item.key)
          titleScores?.set(item.key, routeScore)
          routedCounts.set(root, routes + 1)
        }
        const matchesKeyword = keywordTerms.some((term) => text.includes(term))
        const inKeywordResults = matchesKeyword && keyword.length < RETRIEVAL.KW_CANDIDATES
        if (matchesKeyword) keyword.push(item.key)
        for (const facet of activeFacets)
          if ([item.unit.heading ?? '', item.unit.text ?? ''].some((value) => exactLexicalMatch(value, facet.normalized))) {
            if (facet.candidateKeys.length >= facet.budget) {
              facet.truncated = true
              if (exactOverflow) exactOverflow.set(facet.normalized, [...(exactOverflow.get(facet.normalized) ?? []), item.key])
            } else facet.candidateKeys.push(item.key)
          }
        const score = shortScore(text, inKeywordResults ? directShorts : shorts)
        if (score) {
          short.push(item.key)
          shortScores.set(item.key, score)
        }
      }
      for (const facet of activeFacets) {
        facet.candidateCount = facet.candidateKeys.length
        if (reasonCodes.length) facet.state = 'partial'
      }
      const result = {
        keyword: unique(keyword, RETRIEVAL.KW_CANDIDATES),
        exact: interleaveFacets(facets),
        short: unique(
          short.sort((a, b) => (shortScores.get(b) ?? 0) - (shortScores.get(a) ?? 0)),
          RETRIEVAL.SHORT_CANDIDATES
        ),
        title: unique(title, RETRIEVAL.KW_CANDIDATES),
        facets,
        reasonCodes
      }
      if (opts.trace) {
        const partition = priorityOnly ? ('priority' as const) : ('selected' as const)
        const measuredDuration = Math.max(0, performance.now() - started)
        const record = (
          channel: 'keyword' | 'short' | 'title',
          pool: string[],
          budget: number,
          executed: boolean,
          raw?: Map<string, number>
        ) => {
          const keys = result[channel],
            selected = new Set(keys),
            seen = new Set<string>()
          const omitted = pool.flatMap<{ key: string; reason: 'duplicate_in_channel' | 'channel_budget' }>((key) => {
            const duplicate = seen.has(key)
            seen.add(key)
            return duplicate
              ? [{ key, reason: 'duplicate_in_channel' as const }]
              : !selected.has(key)
                ? [{ key, reason: 'channel_budget' as const }]
                : []
          })
          emit(
            {
              stage: 'channel',
              status: !executed ? 'not_executed' : reasonCodes.length ? 'partial' : 'completed',
              data: {
                channel,
                operation: 'lexical',
                partition,
                queryHash: traceDigest(query),
                queryText: query,
                queryIndex,
                timingBasis: 'shared_lexical_batch',
                expression: channel === 'keyword' ? fq : null,
                terms: channel === 'keyword' ? keywordTerms : channel === 'short' ? shorts : headingTerms,
                candidateScopeHash: priorityOnly ? priorityScopeHash : candidateScopeHash,
                facetIds: [...facetIds],
                budget,
                candidateTotal: null,
                candidates: executed ? keys.map((key, i) => ({ key, rank: i + 1, score: raw?.get(key) ?? null })) : null,
                omitted,
                truncated: omitted.some((item) => item.reason === 'channel_budget') ? true : durable ? null : false,
                reasonCodes: !executed ? ['LEXICAL_CHANNEL_NO_TERMS'] : reasonCodes
              }
            },
            started,
            measuredDuration
          )
        }
        record('keyword', keyword, RETRIEVAL.KW_CANDIDATES, keywordTerms.length > 0, keywordScores)
        record('short', short, RETRIEVAL.SHORT_CANDIDATES, shorts.length > 0, shortScores)
        record('title', title, RETRIEVAL.KW_CANDIDATES, true, titleScores)
        for (const facet of facets)
          emit(
            {
              stage: 'channel',
              status: facet.state === 'unhandled' ? 'not_executed' : facet.state === 'partial' ? 'partial' : 'completed',
              data: {
                channel: 'exact',
                operation: 'lexical',
                partition,
                queryHash: traceDigest(query),
                queryText: query,
                queryIndex,
                timingBasis: 'shared_lexical_batch',
                candidateScopeHash: priorityOnly ? priorityScopeHash : candidateScopeHash,
                facetIds: [...facetIds],
                facet: facet.normalized,
                budget: facet.budget,
                candidateTotal: null,
                candidates: facet.state === 'unhandled' ? null : facet.candidateKeys.map((key, i) => ({ key, rank: i + 1, score: null })),
                omitted: (exactOverflow?.get(facet.normalized) ?? []).map((key) => ({ key, reason: 'exact_facet_budget' as const })),
                truncated: facet.truncated || (durable ? null : false),
                reasonCodes: facet.state === 'unhandled' ? ['EXACT_FACET_UNHANDLED'] : reasonCodes
              }
            },
            started,
            measuredDuration
          )
        emit(
          {
            stage: 'channel',
            status: facets.some((facet) => facet.state !== 'searched') ? 'partial' : 'completed',
            data: {
              channel: 'exact',
              operation: 'merge',
              partition,
              queryHash: traceDigest(query),
              queryText: query,
              queryIndex,
              timingBasis: 'shared_lexical_batch',
              aggregation: 'round_robin_facets',
              candidateScopeHash: priorityOnly ? priorityScopeHash : candidateScopeHash,
              facetIds: [...facetIds],
              budget: facets.reduce((sum, facet) => sum + facet.budget, 0),
              candidateTotal: null,
              candidates: result.exact.map((key, i) => ({ key, rank: i + 1, score: null })),
              omitted: [],
              truncated: null,
              reasonCodes: facets.some((facet) => facet.state === 'unhandled') ? ['EXACT_FACET_UNHANDLED'] : reasonCodes
            }
          },
          started,
          measuredDuration
        )
      }
      return result
    }
    return { prepare, finish }
  }
  type LexicalDomain = ReturnType<typeof lexicalDomain>
  const readLexical = (domain: LexicalDomain) => {
    if (!durable) {
      domain.prepare()
      return domain.finish([])
    }
    const connection = durable.connection
    const rows = withRegisteredKnowledgeRead(connection, session.vaultId, () => queryLexicalCandidates(connection, domain.prepare()!))
    return domain.finish(rows)
  }
  type LexicalResult = ReturnType<LexicalDomain['finish']>
  const mergeLexical = (ordinary: LexicalResult, priority: LexicalResult, query: string, options: LexicalOptions, started: number) => {
    const merge = (channel: 'keyword' | 'short' | 'title') => [...new Set([...priority[channel], ...ordinary[channel]])]
    const facets = ordinary.facets.map((facet, index) => {
      const preferred = priority.facets[index],
        candidateKeys = [...new Set([...preferred.candidateKeys, ...facet.candidateKeys])]
      return {
        ...facet,
        budget: facet.budget + preferred.budget,
        candidateCount: facet.state === 'unhandled' ? null : candidateKeys.length,
        candidateKeys,
        truncated: facet.truncated || preferred.truncated
      }
    })
    const result = {
      keyword: merge('keyword'),
      exact: interleaveFacets(facets),
      short: merge('short'),
      title: merge('title'),
      facets,
      reasonCodes: [...new Set([...priority.reasonCodes, ...ordinary.reasonCodes])]
    }
    if (opts.trace)
      for (const channel of ['keyword', 'short', 'title', 'exact'] as const)
        emit(
          {
            stage: 'channel',
            status: result.reasonCodes.length ? 'partial' : 'completed',
            data: {
              channel,
              operation: 'merge',
              partition: 'merged',
              queryHash: traceDigest(query),
              queryText: query,
              queryIndex: options.traceQueryIndex,
              timingBasis: 'channel_merge',
              aggregation: 'priority_before_selected',
              candidateScopeHash,
              facetIds: [...(options.facetIds ?? [])],
              budget: channel === 'exact' ? facets.reduce((sum, facet) => sum + facet.budget, 0) : RETRIEVAL.KW_CANDIDATES * 2,
              candidateTotal: null,
              candidates: result[channel].map((key, i) => ({ key, rank: i + 1, score: null })),
              omitted: [],
              truncated: null,
              reasonCodes: result.reasonCodes
            }
          },
          started
        )
    return result
  }
  const lexical = (query: string, options: LexicalOptions = {}) => {
    const started = opts.trace ? performance.now() : 0,
      ordinary = readLexical(lexicalDomain(query, false, options))
    if (!priorityRootKeys.size) return ordinary
    return mergeLexical(ordinary, readLexical(lexicalDomain(query, true, options)), query, options, started)
  }
  const lexicalInWorker = async (
    query: string,
    options: LexicalOptions,
    signal?: AbortSignal,
    retryDeadline?: number
  ): Promise<LexicalResult> => {
    if (!durable || durable.connection.inTransaction) return lexical(query, options)
    const connection = durable.connection,
      { runInWorker } = await import('../jobs')
    signal?.throwIfAborted()
    const started = opts.trace ? performance.now() : 0,
      ordinary = lexicalDomain(query, false, options),
      priority = priorityRootKeys.size ? lexicalDomain(query, true, options) : null,
      stamp = readRetrievalDataStamp(connection)
    if (stamp === null) return lexical(query, options)
    let snapshot = lexicalSnapshots.get(connection)
    if (snapshot?.stamp !== stamp) {
      snapshot = { stamp, id: randomUUID() }
      lexicalSnapshots.set(connection, snapshot)
    }
    const snapshotId = snapshot.id
    const assertUnchanged = () => {
      if (readRetrievalDataStamp(connection) !== stamp) throw new Error('KNOWLEDGE_READ_CHANGED')
    }
    const request: LexicalSearchRequest = withRegisteredKnowledgeRead(connection, session.vaultId, () => ({
      file: knowledgeConnectionIdentity(connection),
      requestId: durable.context.requestId,
      policyEpoch: durable.context.policyEpoch,
      snapshotId,
      queries: [ordinary.prepare()!, ...(priority ? [priority.prepare()!] : [])]
    }))
    assertUnchanged()
    const rows = await runInWorker<LexicalCandidateRow[][]>('lexicalSearch', request, undefined, signal)
    signal?.throwIfAborted()
    assertOwnedReadSession(session)
    const current = readRetrievalDataStamp(connection)
    if (current !== stamp) {
      if (canRetryRetrievalRead(stamp, current, retryDeadline)) return lexicalInWorker(query, options, signal)
      throw new Error('KNOWLEDGE_READ_CHANGED')
    }
    const selected = ordinary.finish(rows[0])
    const result = priority ? mergeLexical(selected, priority.finish(rows[1]), query, options, started) : selected
    assertUnchanged()
    return result
  }
  type VectorTraceQuery = { queryHash: string; queryText: string; queryIndex: number; facetIds: readonly string[] }
  const vectorDomain = (v: number[], space: EmbeddingSpace, priorityOnly: boolean, query?: VectorTraceQuery): VectorHits => {
    const started = opts.trace ? performance.now() : 0
    assertOwnedReadSession(session)
    if (!durable || durable.context.vectorBinding.state !== 'available') return noVectors()
    let observed: RetrievalTraceInput | undefined
    const result = durable.connection.transaction(() => {
      const binding = durable.context.vectorBinding
      if (binding.state !== 'available') return noVectors()
      if (space.profile.id !== binding.profileId || space.epochId !== binding.compatibilityEpoch)
        throw new Error('SELECTED_PROFILE_MISMATCH')
      assertEmbeddingSpace(durable.connection, space)
      const index = selectedPhysicalIndex(durable.connection, binding)
      if (v.length !== index.dimension || v.some((n) => !Number.isFinite(n)) || !v.some((n) => n !== 0)) throw new Error('INVALID_VECTOR')
      const eligible = durable.eligibility('vector')
      const rowMembers = new Map(
        members
          .filter((member) => !priorityOnly || inPriority(member.rootRef))
          .flatMap((m) => m.vectorEntries.map((e) => [e.rowid, 'chunk:' + m.chunkRevisionId] as const))
      )
      if (!rowMembers.size) {
        if (opts.trace)
          observed = {
            stage: 'channel',
            status: 'not_executed',
            data: {
              channel: 'vector',
              operation: 'knn',
              partition: priorityOnly ? 'priority' : 'selected',
              queryHash: query?.queryHash ?? null,
              queryText: query?.queryText ?? null,
              queryIndex: query?.queryIndex,
              timingBasis: 'knn_query',
              candidateScopeHash: priorityOnly ? priorityScopeHash : candidateScopeHash,
              facetIds: [...(query?.facetIds ?? [])],
              budget: RETRIEVAL.VEC_CANDIDATES,
              candidateTotal: null,
              candidates: null,
              omitted: [],
              truncated: null,
              reasonCodes: ['SELECTED_VECTOR_MEMBERS_UNAVAILABLE']
            }
          }
        return noVectors()
      }
      const rows = durable.connection
        .prepare(
          `SELECT rowid,distance FROM ${index.table_name}
        WHERE embedding MATCH ? AND rowid IN (SELECT id FROM (${eligible.sql}) WHERE id IN (SELECT value FROM json_each(?)))
        AND k=? ORDER BY distance`
        )
        .all(vecBuffer(v), ...eligible.parameters, JSON.stringify([...rowMembers.keys()]), RETRIEVAL.VEC_CANDIDATES) as {
        rowid: number
        distance: number
      }[]
      const dist = new Map<string, number>()
      for (const row of rows) {
        const key = rowMembers.get(Number(row.rowid))!
        dist.set(key, Math.min(dist.get(key) ?? Infinity, row.distance))
      }
      if (opts.trace)
        observed = {
          stage: 'channel',
          status: 'completed',
          data: {
            channel: 'vector',
            operation: 'knn',
            partition: priorityOnly ? 'priority' : 'selected',
            queryHash: query?.queryHash ?? null,
            queryText: query?.queryText ?? null,
            queryIndex: query?.queryIndex,
            timingBasis: 'knn_query',
            candidateScopeHash: priorityOnly ? priorityScopeHash : candidateScopeHash,
            facetIds: [...(query?.facetIds ?? [])],
            budget: RETRIEVAL.VEC_CANDIDATES,
            candidateTotal: null,
            candidates: [...dist].map(([key, score], i) => ({ key, rank: i + 1, score })),
            physicalIndexId: binding.physicalIndexId,
            selectedRows: rowMembers.size,
            vectorMetric: index.metric,
            physicalCandidates: rows.map((row, i) => ({
              rowId: String(row.rowid),
              key: rowMembers.get(Number(row.rowid))!,
              rank: i + 1,
              score: row.distance
            })),
            omitted: [],
            truncated: null,
            reasonCodes: []
          }
        }
      return { keys: [...dist.keys()], dist, qv: v, metric: index.metric }
    })()
    // A diagnostic callback may revoke authority. Deliver only after SQLite
    // closes this read transaction so aborting cannot roll that write back.
    if (observed) emit(observed, started)
    return result
  }
  const vectors = (v: number[], space: EmbeddingSpace, query?: VectorTraceQuery): VectorHits => {
    const started = opts.trace ? performance.now() : 0
    const ordinary = vectorDomain(v, space, false, query)
    if (!priorityRootKeys.size) return ordinary
    // The same query vector/profile/generation is reused; KNN's allowed rowids
    // intersect the selected effective membership before each independent k.
    const priority = vectorDomain(v, space, true, query)
    const result = {
      ...ordinary,
      keys: [...new Set([...priority.keys, ...ordinary.keys])],
      dist: new Map([...ordinary.dist, ...priority.dist])
    }
    if (opts.trace)
      emit(
        {
          stage: 'channel',
          status: 'completed',
          data: {
            channel: 'vector',
            operation: 'merge',
            partition: 'merged',
            queryHash: query?.queryHash ?? null,
            queryText: query?.queryText ?? null,
            queryIndex: query?.queryIndex,
            timingBasis: 'channel_merge',
            aggregation: 'priority_before_selected',
            candidateScopeHash,
            facetIds: [...(query?.facetIds ?? [])],
            budget: RETRIEVAL.VEC_CANDIDATES * 2,
            candidateTotal: null,
            candidates: result.keys.map((key, i) => ({ key, rank: i + 1, score: result.dist.get(key) ?? null })),
            omitted: [],
            truncated: null,
            reasonCodes: []
          }
        },
        started
      )
    return result
  }
  /** Each rowid comes from this request's owned scope, after Cornell filtering.
   * The worker receives no source body and cannot select a different index. */
  const similarityVectors = async (
    input: SimilarityInput,
    vectors: number[][],
    space: EmbeddingSpace,
    minSimilarity: number,
    limit: number,
    requireAllProjections: boolean
  ) => {
    const [{ runInWorker }, { assertSimilarityInput }] = await Promise.all([import('../jobs'), import('./similarityInput')])
    if (input.reader !== session) throw new Error('SIMILARITY_READER_MISMATCH')
    assertSimilarityInput(input)
    if (!durable) return []
    const { vectorBinding: binding, manifestId, requestId, policyEpoch } = durable.context
    if (binding.state !== 'available') return []
    if (space.profile.id !== binding.profileId || space.epochId !== binding.compatibilityEpoch) throw new Error('SELECTED_PROFILE_MISMATCH')
    assertEmbeddingSpace(durable.connection, space)
    const rowIds = new Float64Array(members.reduce((sum, member) => sum + member.vectorEntries.length, 0))
    let offset = 0
    for (const member of members) for (const entry of member.vectorEntries) rowIds[offset++] = entry.rowid
    if (!rowIds.length) return []
    const request: SimilaritySearchRequest = {
      file: knowledgeConnectionIdentity(durable.connection),
      binding,
      manifestId,
      requestId,
      policyEpoch,
      rowIds,
      vectors: vectors.map((vector) => Float32Array.from(vector)),
      limit,
      minSimilarity,
      requireAllProjections
    }
    const result = await runInWorker<SimilarityMatch[]>('similarity', request, undefined, session.signal).finally(() =>
      assertSimilarityInput(input)
    )
    assertEmbeddingSpace(durable.connection, space)
    selectedPhysicalIndex(durable.connection, binding)
    const currentCornell = cornellNotes
      ? durable.connection.prepare("SELECT 1 FROM notes WHERE id=? AND kind='cornell' AND deleted_at IS NULL AND ai_excluded=0")
      : null
    for (const { key, rowId } of result) {
      const member = memberMap.get(key)
      if (!member?.vectorEntries.some((entry) => entry.rowid === rowId) || (currentCornell && !currentCornell.get(member.rootRef.entityId)))
        throw new Error('SIMILARITY_MEMBERSHIP_CHANGED')
    }
    return result
  }
  return {
    lexical,
    lexicalInWorker,
    vectors,
    similarityVectors,
    hydrate,
    hydrateInWorker,
    domainRoots: session.domainRoots.filter(allowedRoot),
    unavailable: session.unavailable.filter((item) => allowedRoot(item.rootRef)),
    roots,
    selectedMemberCount: members.length,
    scopeFingerprint: candidateScopeHash || null,
    unindexedMembers,
    unvectorizedMembers
  }
}

/** Round-robin keeps each requested object present before any second candidate. */
function interleaveFacets(facets: LexicalFacetCandidates[]): string[] {
  const keys = new Set<string>()
  for (let i = 0; i < Math.max(0, ...facets.map((f) => f.candidateKeys.length)); i++)
    for (const facet of facets) if (facet.candidateKeys[i]) keys.add(facet.candidateKeys[i])
  return [...keys]
}
