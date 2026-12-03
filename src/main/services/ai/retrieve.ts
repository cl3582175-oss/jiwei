import type { ChatScope } from '@shared/schemas'
import type { KnowledgeSearchResult, KnowledgeStatus, SearchHit } from '@shared/types'
import { embedWithProfile } from './embedding'
import { assertSimilarityInput, type SimilarityInput } from './similarityInput'
import { normalizeQuery } from '../../lib/textNormalize'
import { ftsTerms, shortTerms } from '../../lib/fts'
import { selectEvidence, groupEvidence, foldEvidenceCopies, type EvidenceGrouping, type EvidenceGroup } from './evidenceSelection'
import { rerankEvidence, type RerankerStatus } from './rerank'
import { rerankInstalledEvidence } from './localReranker'
import { selectedCandidates, noVectors, type RetrievalOptions, type LexicalFacetCandidates } from './retrievalCandidates'
export { RETRIEVAL } from './retrievalCandidates'
export type { RetrievalOptions } from './retrievalCandidates'
import type { RecordingFilters } from '@shared/lens'
import { setImmediate } from 'node:timers/promises'
import { assertOwnedReadSession, usesFixedRetrievalProfile } from './requestReadSession'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { prepareQuery, resolveQueryScope, bindQueryPlan, queryLexicalSchedule, QUERY_VECTOR_LIMIT } from './queryPlan'
import { LEXICAL_NORMALIZATION, normalizeLexical, type ExactFacet } from '../../lib/lexical'
import { selectedContextHit } from './selectedContext'
import { followingPassages } from './adjacentContext'
import type { EvidenceCandidateView, EvidenceTextUnit } from './evidenceReader'
import { tr } from '../../lib/messages'
import {
  createRetrievalTrace,
  traceDigest,
  type RetrievalTrace,
  type RetrievalTraceInput,
  type RetrievalTraceReceipt
} from './retrievalTrace'

// 混合检索：关键词（FTS5 trigram）+ 向量（sqlite-vec）→ RRF 融合 → 时间与可信度加权。
//   - 检索单位：笔记的康奈尔行 / 总结段落，资料的分段
//   - 隐私：“不发送给 AI”的笔记与资料、已删除内容一律排除
//   - 时间：已过时 ×0.55、存疑 ×0.85；AI 生成未审阅 ×0.85；最近修改的内容略微加分
//   - 每条结果都带学习日期、修改时间、状态与来源，供模型判断新旧冲突

const RRF_K = 60
const SHORT_MATCH_WEIGHT = 0.8
const DAY = 86_400_000
// Reserve time for selected-body hydration, evidence allocation and tool output.
// This is cooperative: a synchronous SQLite statement can still overrun it.
const RETURN_RESERVE_MS = 1000

/** 知识库入口只产生笔记和资料，网页命中由联网工具提供。 */
export type KnowledgeHit = SearchHit & { parentType: 'note' | 'source' }

/** Facts about this search operation, not whole-source or answer coverage. */
export interface RetrievalResult {
  hits: KnowledgeHit[]
  availability: 'empty_domain' | 'ready' | 'partial' | 'not_ready' | 'skipped'
  method: 'none' | 'lexical' | 'hybrid'
  reasonCodes: string[]
  trace?: RetrievalTraceReceipt
  lexicalFacets?: (Omit<LexicalFacetCandidates, 'candidateKeys'> & { returnedEvidenceCount: number; reasonCode?: string })[]
  evidenceGroups?: EvidenceGroup[]
  grouping?: Omit<EvidenceGrouping, 'groups'>
  reranker?: RerankerStatus
  queryFacets?: {
    id: string
    lexical: 'searched' | 'partial' | 'unhandled'
    vector: 'searched' | 'unavailable' | 'unhandled'
    candidateCount: number
    returnedEvidenceCount: number
  }[]
}

/** Fixed feedback contains no hidden titles, query excerpts or root counts. */
function availabilityFeedback(result: RetrievalResult, zh: boolean): string {
  if (result.reasonCodes.includes('QUERY_SCOPE_UNRESOLVED'))
    return zh
      ? '指定的资料范围尚不能在授权集合内确定，尚未读取资料；请用户明确选择。'
      : 'The named source scope could not be resolved inside the authorized selection; no sources were read. Ask the user to select sources.'
  if (result.reasonCodes.includes('RETRIEVAL_DEADLINE_EXHAUSTED'))
    return zh
      ? '本次检索时间预算已用尽，只返回已取得的范围内证据；部分检索尚未完成。请说明这一限制，不要据此判断没有相关内容或声称已读全部资料。'
      : 'The search time budget was exhausted. Only evidence already obtained within scope is returned; some search work remains unfinished. Explain this limitation; do not infer absence or claim every material was read.'
  if (
    result.reasonCodes.includes('QUERY_FACET_UNHANDLED') ||
    result.reasonCodes.includes('QUERY_FACET_NOT_RETURNED') ||
    result.reasonCodes.includes('QUERY_VARIANT_UNHANDLED')
  )
    return zh
      ? '本次部分编号或子问题超出检索或结果预算，尚未提供其对应证据；请说明未处理部分，不要把它当成没有相关内容。'
      : 'Some identifiers or subquestions exceeded the search or result budget and have no returned evidence. Explain the unhandled parts; do not infer that the sources contain no relevant content.'
  if (result.availability === 'not_ready')
    return zh
      ? '资料尚未准备好，尚未检索这些资料。请仅依据用户输入和实际提供的材料回答，并说明这一限制；不要据此判断资料中没有相关内容。'
      : 'The materials are not ready and have not been searched. Use only the user input and supplied material, explain this limitation, and do not infer that the unread materials contain no relevant content.'
  if (
    result.availability === 'partial' &&
    result.reasonCodes.some((code) => code === 'EXACT_FACET_UNHANDLED' || code === 'EXACT_FACET_NOT_RETURNED')
  )
    return zh
      ? '本次部分编号或精确条件超出检索或结果预算，尚未提供其对应证据。请说明这一限制，不要把未处理的条件当成没有匹配；返回结果也不代表已读全部材料。'
      : 'Some identifiers or exact conditions exceeded the search or result budget and have no returned evidence. Explain this limitation; do not treat unhandled conditions as having no match or claim that every material was read.'
  if (result.availability === 'partial')
    return zh
      ? '部分资料尚未准备好，本次只检索了可读取的材料。请说明这一限制，不要声称已读全部资料或据此判断未读资料中没有相关内容。'
      : 'Some materials are not ready; only the readable materials were searched. Explain this limitation and do not claim all materials were read or infer absence from unread materials.'
  if (result.method === 'lexical')
    if (result.reasonCodes.includes('VECTOR_QUERY_TIMEOUT'))
      return zh
        ? '语义检索未能在时间预算内完成，本次返回范围内的关键词结果；检索结果不代表已阅读全部资料。'
        : 'Semantic search did not complete within its time budget. These are scoped keyword results, not a claim that all materials were read.'
  if (result.method === 'lexical')
    return zh
      ? '本次使用关键词检索，语义检索不可用。检索结果不代表已阅读全部资料。'
      : 'This search used keywords; semantic search was unavailable. Search results do not mean every material was read.'
  return ''
}

export function retrievalFeedback(result: RetrievalResult, zh: boolean): string {
  return availabilityFeedback(result, zh)
}

/** Preserve completed hits and expose only safe, user-facing availability. */
export function requireKnowledgeSearchResult(result: RetrievalResult): KnowledgeSearchResult {
  if (result.availability === 'not_ready') throw new Error('RETRIEVAL_NOT_READY')
  return {
    hits: result.hits,
    availability: result.availability,
    searchNotice:
      result.availability === 'partial'
        ? tr(
            '部分资料尚未就绪，或部分查询尚未完成。结果仅涵盖已检索的内容。',
            'Some sources or search steps were unavailable. Results cover only the material already searched.'
          )
        : null
  }
}

export function requireRetrievalHits(result: RetrievalResult): KnowledgeHit[] {
  return requireKnowledgeSearchResult(result).hits
}

const clampSim = (sim: number): number => Math.max(0, Math.min(1, sim))

export function weight(h: SearchHit): number {
  let w = 1
  if (h.status === 'outdated') w *= 0.55
  else if (h.status === 'disputed') w *= 0.85
  if (h.origin === 'ai') w *= 0.85
  // 最近修改的内容略微加分（半衰期约半年，最多 +15%）
  const now = Date.now()
  if (h.updatedAt && Number.isFinite(h.updatedAt) && h.updatedAt <= now) w *= 1 + 0.15 * Math.exp(-(now - h.updatedAt) / (180 * DAY))
  return w
}

function selectedNoteOrigin(
  session: NonNullable<RetrievalOptions['readSession']>,
  view: EvidenceCandidateView,
  unit: EvidenceTextUnit
): SearchHit['origin'] {
  if (view.rootRef.entityType !== 'note') return null
  if (view.nativeNote) return view.nativeNote.blocks.find(({ id }) => id === unit.nativeId)?.origin ?? null
  if (view.binding.kind !== 'durable_manifest') return null
  const ids = [...new Set(unit.nativeRefs.flatMap(({ location }) => ('blockId' in location && location.blockId ? [location.blockId] : [])))]
  if (!ids.length) return null
  const rows = session.connection
    .prepare(
      `SELECT b.origin FROM blocks b JOIN source_input_epochs e ON e.root_type='note' AND e.root_id=b.note_id
     JOIN representation_revisions r ON r.id=? AND r.root_type='note' AND r.root_id=b.note_id AND r.source_epoch=e.epoch
     WHERE b.note_id=? AND b.deleted_at IS NULL AND b.id IN (SELECT value FROM json_each(?))`
    )
    .all(view.binding.revisionId, view.rootRef.entityId, JSON.stringify(ids)) as { origin: SearchHit['origin'] }[]
  return rows.length === ids.length && rows.every(({ origin }) => origin === rows[0].origin) ? rows[0].origin : null
}

export async function retrieve(
  query: string,
  scope: ChatScope,
  limit = 8,
  filters: RecordingFilters = {},
  prefer?: string | null,
  _allow?: { sourceIds: string[] },
  opts: RetrievalOptions = {}
): Promise<RetrievalResult> {
  if (!opts.readSession) throw new Error('OWNED_READ_SESSION_REQUIRED')
  const traceSink = opts.traceSink ?? opts.readSession.traceSink
  if (!traceSink) return retrieveSelected(query, scope, limit, filters, prefer, opts)
  assertOwnedReadSession(opts.readSession)
  const trace = createRetrievalTrace(opts.readSession.requestId, traceSink)!,
    started = performance.now()
  try {
    const result = await retrieveSelected(query, scope, limit, filters, prefer, opts, trace)
    opts.readSession.assertCurrent()
    trace.emit(
      {
        stage: 'finish',
        status: result.availability === 'partial' ? 'partial' : 'completed',
        data: {
          availability: result.availability,
          method: result.method,
          returnedCount: result.hits.length,
          reasonCodes: result.reasonCodes
        }
      },
      Math.max(0, performance.now() - started)
    )
    opts.readSession.assertCurrent()
    return { ...result, trace: trace.receipt() }
  } catch (error) {
    trace.emit(
      {
        stage: 'finish',
        status: 'failed',
        data: {
          availability: null,
          method: null,
          returnedCount: null,
          reasonCodes: [opts.readSession.signal?.aborted || opts.signal?.aborted ? 'RETRIEVAL_CANCELED' : 'RETRIEVAL_EXECUTION_FAILED']
        }
      },
      Math.max(0, performance.now() - started)
    )
    throw error
  }
}

export interface SimilarityResult {
  hits: (KnowledgeHit & { sim: number; matchedProjections: number })[]
  availability: 'ready' | 'partial' | 'not_ready' | 'empty_domain' | 'skipped'
  reasonCodes: string[]
  /** Directed input coverage: each projection matches a unit of the same parent.
   * It is not a claim that every byte of the candidate document is duplicated. */
  aggregation: 'best_projection' | 'all_input_projections'
  inputProjections: number
  inputBasis: SimilarityInput['basis']
}
export async function similarTo(
  input: SimilarityInput,
  limit: number,
  minSim: number,
  options: { distinctCornellNotes?: boolean; requireAllProjections?: boolean } = {}
): Promise<SimilarityResult> {
  assertSimilarityInput(input)
  const session = input.reader,
    aggregation = options.requireAllProjections ? ('all_input_projections' as const) : ('best_projection' as const),
    result = (availability: SimilarityResult['availability'], reasonCodes: string[] = []): SimilarityResult => ({
      hits: [],
      availability,
      reasonCodes,
      aggregation,
      inputProjections: 0,
      inputBasis: input.basis
    })
  if (!input.text.trim() || limit <= 0) return result('skipped')
  const candidates = selectedCandidates(session, { type: 'all' }, {}, { cornellOnly: options.distinctCornellNotes })
  if (!candidates.domainRoots.length) return result('empty_domain')
  if (!candidates.roots.length) return result('not_ready', ['RETRIEVAL_NOT_READY'])
  const durable = session.durable
  if (!durable || durable.context.vectorBinding.state !== 'available') return result('not_ready', ['SELECTED_VECTOR_UNAVAILABLE'])
  let encoded: Awaited<ReturnType<typeof embedWithProfile>>
  try {
    encoded = await embedWithProfile({
      connection: session.connection,
      vaultId: session.vaultId,
      conversationId: durable.context.conversationId,
      kind: 'doc',
      readSession: session,
      similarityInput: input,
      inputs: [{ text: input.text, root: input.root }]
    })
  } catch {
    // Only model/capacity failures degrade. Owner expiry/revocation still fails.
    assertSimilarityInput(input)
    return result('not_ready', ['SIMILARITY_ENCODING_UNAVAILABLE'])
  }
  assertSimilarityInput(input)
  if (encoded.state !== 'available') return result('not_ready', [encoded.reasonCode])
  const ranked = await candidates.similarityVectors(
    input,
    encoded.vectors,
    encoded.space,
    minSim,
    limit,
    options.requireAllProjections === true
  )
  assertSimilarityInput(input)
  const matches = new Map(ranked.map((row) => [row.key, row]))
  const rankedKeys = ranked.map((row) => row.key)
  const hydrated =
    process.type === 'browser' ? await candidates.hydrateInWorker(rankedKeys, session.signal) : candidates.hydrate(rankedKeys)
  const hits = hydrated.map(({ key, view, unit }): SimilarityResult['hits'][number] => {
    const match = matches.get(key)!
    return {
      ...selectedContextHit(session, view, unit),
      score: match.sim,
      sim: match.sim,
      matchedProjections: match.matchedProjections,
      via: 'semantic',
      learnedAt: null,
      updatedAt: null,
      status: null,
      origin: null
    }
  })
  assertSimilarityInput(input)
  const incomplete =
    candidates.unavailable.length > 0 ||
    candidates.unvectorizedMembers > 0 ||
    candidates.roots.some((root) => root.kind !== 'durable_manifest')
  return {
    hits,
    availability: incomplete ? 'partial' : 'ready',
    reasonCodes: incomplete ? ['SELECTED_MEMBERS_UNAVAILABLE'] : [],
    aggregation,
    inputProjections: encoded.vectors.length,
    inputBasis: input.basis
  }
}

/** Real session route: channels and hydration all use one selected input. */
async function retrieveSelected(
  query: string,
  scope: ChatScope,
  limit: number,
  filters: RecordingFilters,
  prefer: string | null | undefined,
  opts: RetrievalOptions,
  capture?: RetrievalTrace
): Promise<RetrievalResult> {
  const session = opts.readSession!
  // Candidate producers only receive a collector when their detailed payloads
  // will be used. Summary runs measure query, scope and outcome without
  // computing diagnostic ranks, candidate arrays or per-channel fingerprints.
  const trace = capture?.detail === 'detailed' ? capture : undefined
  const queryStarted = capture ? performance.now() : 0
  const signals = [session.signal, opts.signal].filter((signal): signal is AbortSignal => !!signal)
  const callerSignal = signals.length ? AbortSignal.any(signals) : undefined
  const vectorTimeoutMs = opts.vectorTimeoutMs ?? 60_000
  if (!Number.isSafeInteger(vectorTimeoutMs) || vectorTimeoutMs < 1 || vectorTimeoutMs > 300_000)
    throw new Error('INVALID_VECTOR_QUERY_BUDGET')
  if (opts.deadline !== undefined && !Number.isFinite(opts.deadline)) throw new Error('INVALID_RETRIEVAL_DEADLINE')
  const searchDeadline = (opts.deadline ?? Infinity) - RETURN_RESERVE_MS,
    searchRemaining = () => searchDeadline - performance.now()
  callerSignal?.throwIfAborted()
  assertOwnedReadSession(session)
  const intent = session.queryPlan ? null : prepareQuery({ text: query })
  const access = intent ? createKnowledgeAccess(session.connection, session.vaultId) : null
  const resolution = intent
    ? resolveQueryScope(
        intent,
        session.domainRoots.flatMap((root) => {
          const metadata = access!.visibleMetadata(root, session.conversationId)
          return metadata ? [metadata] : []
        })
      )
    : null
  const plan = session.queryPlan ?? bindQueryPlan(intent!, resolution!, { requestId: session.requestId, scopeHash: session.scopeHash })
  const originalQuery = plan.queryVariants[0]?.query ?? query
  capture?.emit(
    {
      stage: 'query',
      status: 'completed',
      data: {
        originalQuery: plan.originalQuery,
        issuedQuery: query,
        normalizedQuery: normalizeQuery(query),
        scopeHash: session.scopeHash,
        planId: plan.id
      }
    },
    Math.max(0, performance.now() - queryStarted)
  )
  if (capture) session.assertCurrent()
  query = normalizeQuery(query)
  const noWork = (result: RetrievalResult, reason: string): RetrievalResult => {
    capture?.emit({
      stage: 'execution',
      status: 'not_executed',
      data: {
        stages: ['channel', 'rrf', 'weight', 'rerank', 'selection', 'dedup', 'read', 'supplement'],
        reasonCodes: [reason]
      }
    })
    if (capture) session.assertCurrent()
    return result
  }
  const emptyScopeTrace = (reason: string, knownEmpty = false) => {
    capture?.emit({
      stage: 'scope',
      status: knownEmpty ? 'completed' : 'not_executed',
      data: {
        scopeHash: session.scopeHash,
        candidateScopeHash: null,
        scopeKind: scope.type,
        selectedRoots: knownEmpty ? 0 : null,
        selectedMembers: knownEmpty ? 0 : null,
        unavailableRoots: knownEmpty ? 0 : null,
        roots: knownEmpty ? [] : null,
        manifestIds: [],
        reasonCodes: [reason]
      }
    })
    if (capture) session.assertCurrent()
  }
  if (plan.reasonCodes.includes('QUERY_SCOPE_UNRESOLVED')) {
    emptyScopeTrace('QUERY_SCOPE_UNRESOLVED')
    return noWork({ hits: [], availability: 'not_ready', method: 'none', reasonCodes: plan.reasonCodes }, 'QUERY_SCOPE_UNRESOLVED')
  }
  if (session.emptyScope || session.emptyDomain) {
    emptyScopeTrace('EMPTY_DOMAIN', true)
    return noWork({ hits: [], availability: 'empty_domain', method: 'none', reasonCodes: [] }, 'EMPTY_DOMAIN')
  }
  if (!query || limit <= 0) {
    emptyScopeTrace('EMPTY_QUERY_OR_LIMIT')
    return noWork({ hits: [], availability: 'skipped', method: 'none', reasonCodes: ['EMPTY_QUERY_OR_LIMIT'] }, 'EMPTY_QUERY_OR_LIMIT')
  }
  const candidateOpts = {
    ...opts,
    trace,
    ...(resolution?.narrowed ? { queryRoots: resolution.roots } : {})
  }
  const scopeStarted = capture ? performance.now() : 0
  const candidates = selectedCandidates(session, scope, filters, candidateOpts)
  if (capture) {
    const selectedManifest = trace ? undefined : candidates.roots.find((binding) => binding.kind === 'durable_manifest')?.manifestId
    capture.emit(
      {
        stage: 'scope',
        status: 'completed',
        data: {
          scopeHash: session.scopeHash,
          candidateScopeHash: candidates.scopeFingerprint,
          scopeKind: scope.type,
          selectedRoots: candidates.roots.length,
          selectedMembers: candidates.selectedMemberCount,
          unavailableRoots: candidates.unavailable.length,
          roots: trace
            ? candidates.roots.map((binding) => ({
                rootRef: binding.rootRef,
                versionId: binding.kind === 'durable_manifest' ? binding.revisionId : binding.snapshotId,
                manifestId: binding.kind === 'durable_manifest' ? binding.manifestId : null
              }))
            : null,
          manifestIds: trace
            ? [...new Set(candidates.roots.flatMap((binding) => (binding.kind === 'durable_manifest' ? [binding.manifestId] : [])))]
            : selectedManifest
              ? [selectedManifest]
              : [],
          reasonCodes: candidates.unavailable.length ? ['SELECTED_MEMBERS_UNAVAILABLE'] : []
        }
      },
      Math.max(0, performance.now() - scopeStarted)
    )
    session.assertCurrent()
  }
  if (!candidates.domainRoots.length)
    return noWork({ hits: [], availability: 'empty_domain', method: 'none', reasonCodes: [] }, 'EMPTY_DOMAIN')
  let missing = candidates.unavailable.length > 0 || candidates.unindexedMembers > 0
  if (!candidates.roots.length)
    return noWork({ hits: [], availability: 'not_ready', method: 'none', reasonCodes: ['RETRIEVAL_NOT_READY'] }, 'RETRIEVAL_NOT_READY')
  const supplementStarted = capture ? performance.now() : 0
  if (opts.focusFacetIds?.length) {
    capture?.emit({
      stage: 'supplement',
      status: 'started',
      data: {
        phase: 'started',
        facetIds: [...opts.focusFacetIds],
        budget: limit,
        returnedCount: null,
        reasonCodes: []
      }
    })
    if (capture) session.assertCurrent()
  }
  const schedule = queryLexicalSchedule(plan, query === normalizeQuery(originalQuery) ? '' : query, { focusFacetIds: opts.focusFacetIds }),
    lexicalRuns: { job: (typeof schedule.jobs)[number]; result: ReturnType<typeof candidates.lexical> }[] = []
  const focus = opts.focusFacetIds ? new Set(opts.focusFacetIds) : null
  const plannedExact = plan.identifiers
    .filter(
      (identifier) =>
        !focus || plan.facets.some((facet) => focus.has(facet.id) && normalizeLexical(facet.question).includes(identifier.normalized))
    )
    .map(({ original, normalized, normalizationVersion }): ExactFacet => {
      if (normalizationVersion !== LEXICAL_NORMALIZATION) throw new Error('QUERY_IDENTIFIER_NORMALIZATION_UNSUPPORTED')
      return { original, normalized, normalizationVersion }
    })
  for (const job of schedule.jobs) {
    if (searchRemaining() <= 0) break
    if (lexicalRuns.length) await setImmediate()
    callerSignal?.throwIfAborted()
    session.assertCurrent()
    if (searchRemaining() <= 0) break
    const focusRoots = job.focus
      ? plan.entities
          .filter((entity) => normalizeQuery(entity.original) === normalizeQuery(job.focus!))
          .flatMap((entity) => entity.candidates)
      : []
    const focused = focusRoots.length
      ? selectedCandidates(session, scope, filters, {
          ...candidateOpts,
          queryRoots: focusRoots.filter(
            (root) =>
              !candidateOpts.queryRoots ||
              candidateOpts.queryRoots.some(
                (selected) =>
                  selected.entityType === root.entityType && selected.entityId === root.entityId && selected.vaultId === root.vaultId
              )
          )
        })
      : candidates
    const lexicalOptions = {
      ...job,
      ...(trace ? { traceQueryIndex: lexicalRuns.length } : {}),
      ...(!lexicalRuns.length ? { exactFacets: plannedExact } : {})
    }
    const result =
      process.type === 'browser'
        ? await focused.lexicalInWorker(job.query, lexicalOptions, callerSignal, searchDeadline)
        : focused.lexical(job.query, lexicalOptions)
    lexicalRuns.push({ job, result })
  }
  const omittedJobs = schedule.jobs.slice(lexicalRuns.length),
    outsideFocus = focus ? plan.facets.filter((facet) => !focus.has(facet.id)).map((facet) => facet.id) : []
  if (capture && (omittedJobs.length || schedule.unhandledFacetIds.length || schedule.unhandledAuxiliary || outsideFocus.length)) {
    capture.emit({
      stage: 'execution',
      status: 'not_executed',
      data: {
        stages: ['channel'],
        scope: 'queries',
        queryIndices: omittedJobs.map((_, i) => lexicalRuns.length + i),
        facetIds: [...new Set([...outsideFocus, ...schedule.unhandledFacetIds, ...omittedJobs.flatMap((job) => job.facetIds)])],
        reasonCodes: [
          ...(omittedJobs.length ? ['LEXICAL_QUERY_JOBS_NOT_EXECUTED'] : []),
          ...(schedule.unhandledFacetIds.length ? ['QUERY_FACET_UNHANDLED'] : []),
          ...(schedule.unhandledAuxiliary ? ['QUERY_VARIANT_UNHANDLED'] : []),
          ...(outsideFocus.length ? ['OUTSIDE_SUPPLEMENT_FOCUS'] : [])
        ]
      }
    })
    session.assertCurrent()
  }
  const lexical = {
    keyword: [...new Set(lexicalRuns.flatMap((run) => run.result.keyword))],
    short: [...new Set(lexicalRuns.flatMap((run) => run.result.short))],
    exact: [...new Set(lexicalRuns.flatMap((run) => run.result.exact))],
    title: [...new Set(lexicalRuns.flatMap((run) => run.result.title))],
    facets: lexicalRuns.length
      ? lexicalRuns.flatMap((run) => run.result.facets)
      : plannedExact.map((facet) => ({
          ...facet,
          state: 'unhandled' as const,
          budget: 0,
          candidateCount: null,
          truncated: false,
          candidateKeys: [] as string[]
        })),
    reasonCodes: [...new Set(lexicalRuns.flatMap((run) => run.result.reasonCodes))]
  }
  const lexicalInvalid = lexical.reasonCodes.length > 0
  missing ||= lexicalInvalid
  let vectorExecuted = false
  let vectorWorkStarted = false
  let vector = noVectors()
  const vectorRuns: { facetIds: string[]; result: ReturnType<typeof noVectors> }[] = []
  const combinedVectorQuery = !focus && [...originalQuery].length <= 512
  const vectorJobs = focus
    ? plan.facets
        .filter((facet) => focus.has(facet.id))
        .slice(0, QUERY_VECTOR_LIMIT)
        .map((facet) => ({ query: facet.question, facetIds: [facet.id] }))
    : combinedVectorQuery
      ? [{ query: originalQuery, facetIds: plan.facets.map((facet) => facet.id) }]
      : [plan.facets.at(-1), ...plan.facets.slice(0, -1)]
          .filter((facet) => !!facet)
          .slice(0, QUERY_VECTOR_LIMIT)
          .map((facet) => ({ query: facet.question, facetIds: [facet.id] }))
  const durable = session.durable
  let vectorReason =
    durable?.context.vectorBinding.state === 'vector_unavailable' ? durable.context.vectorBinding.reasonCode : 'SELECTED_VECTOR_UNAVAILABLE'
  const vectorBudget = Math.floor(Math.min(vectorTimeoutMs, searchRemaining()))
  if (durable?.context.vectorBinding.state === 'available' && vectorBudget < 1) vectorReason = 'VECTOR_QUERY_TIMEOUT'
  if (durable?.context.vectorBinding.state === 'available' && vectorBudget >= 1) {
    vectorWorkStarted = true
    const deadline = performance.now() + vectorBudget
    const timeout = AbortSignal.timeout(vectorBudget)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
    try {
      const encoded = await embedWithProfile({
        connection: durable.connection,
        vaultId: session.vaultId,
        conversationId: durable.context.conversationId,
        kind: 'query',
        readSession: session,
        signal,
        inputs: vectorJobs.map((job) => ({ text: normalizeQuery(job.query) }))
      })
      callerSignal?.throwIfAborted()
      session.assertCurrent()
      if (timeout.aborted || performance.now() >= deadline) vectorReason = 'VECTOR_QUERY_TIMEOUT'
      else if (encoded.state === 'available') {
        for (const [index, job] of vectorJobs.entries())
          vectorRuns.push({
            facetIds: job.facetIds,
            result: candidates.vectors(
              encoded.vectors[index],
              encoded.space,
              trace
                ? {
                    queryHash: traceDigest(normalizeQuery(job.query)),
                    queryText: normalizeQuery(job.query),
                    queryIndex: index,
                    facetIds: job.facetIds
                  }
                : undefined
            )
          })
        const executed = vectorRuns.find((run) => run.result.qv)
        vector = { ...noVectors(), qv: executed?.result.qv ?? null, metric: executed?.result.metric }
        for (const run of vectorRuns) {
          for (const key of run.result.keys) vector.dist.set(key, Math.min(vector.dist.get(key) ?? Infinity, run.result.dist.get(key)!))
        }
        vector.keys = [...vector.dist.keys()].sort((a, b) => vector.dist.get(a)! - vector.dist.get(b)!)
        // SQLite is synchronous. Discard an over-budget result instead of
        // reporting success merely because its timer callback could not run.
        callerSignal?.throwIfAborted()
        if (timeout.aborted || performance.now() >= deadline) {
          vector = noVectors()
          vectorRuns.length = 0
          vectorReason = 'VECTOR_QUERY_TIMEOUT'
        } else {
          vectorExecuted = !!vector.qv
          if (!vectorExecuted) vectorReason = 'SELECTED_VECTOR_MEMBERS_UNAVAILABLE'
        }
      } else vectorReason = encoded.reasonCode
    } catch (error) {
      // A missing/incompatible/drifted model degrades only vectors; expired
      // request authority remains an error and cannot revive cached content.
      callerSignal?.throwIfAborted()
      session.assertCurrent()
      vector = noVectors()
      vectorRuns.length = 0
      if (timeout.aborted || performance.now() >= deadline) vectorReason = 'VECTOR_QUERY_TIMEOUT'
      else if (error instanceof Error && error.message === 'EVALUATION_FINAL_ANSWER_CALL_RESERVED') vectorReason = error.message
      else vectorReason = 'VECTOR_QUERY_UNAVAILABLE'
    }
  }
  if (trace && !vectorExecuted && !vectorRuns.length) {
    trace.emit({
      stage: 'channel',
      status: !vectorWorkStarted ? 'not_executed' : vectorReason === 'VECTOR_QUERY_TIMEOUT' ? 'partial' : 'unavailable',
      data: {
        channel: 'vector',
        operation: 'knn',
        partition: 'merged',
        queryHash: null,
        candidateScopeHash: candidates.scopeFingerprint,
        facetIds: vectorJobs.flatMap((job) => job.facetIds),
        budget: Math.max(0, vectorBudget),
        candidateTotal: null,
        candidates: null,
        omitted: [],
        truncated: null,
        reasonCodes: [vectorReason]
      }
    })
    session.assertCurrent()
  }
  const fusionStarted = trace ? performance.now() : 0
  const scores = new Map<string, number>(),
    lexicalKeys = new Set([...lexical.keyword, ...lexical.short, ...lexical.exact, ...lexical.title])
  type WeightedRanks = [runs: string[][], weight: number, channel: 'keyword' | 'short' | 'exact' | 'vector' | 'title']
  // Overlapping keyword and short-term matches are one lexical signal.
  const rankedSignals: WeightedRanks[][] = [
    [
      [lexicalRuns.map(({ result }) => result.keyword), 1, 'keyword'],
      [lexicalRuns.map(({ result }) => result.short), 1, 'short']
    ],
    [[lexicalRuns.map(({ result }) => result.exact), 1.5, 'exact']],
    [[vectorRuns.map(({ result }) => result.keys), 1.2, 'vector']]
  ]
  // A title-only lookup still needs routing results (including reserved project
  // candidates). Once actual lexical content matches exist, do not give title
  // metadata the same independent vote as the requested body facts.
  if (!lexical.keyword.length && !lexical.short.length && !lexical.exact.length)
    rankedSignals.push([[lexicalRuns.map(({ result }) => result.title), 1.5, 'title']])
  const traceVotes: Extract<RetrievalTraceInput, { stage: 'rrf' }>['data']['votes'] | undefined = trace ? [] : undefined
  for (const signal of rankedSignals) {
    const strongest = new Map<string, NonNullable<typeof traceVotes>[number]>()
    for (const [runs, weight, channel] of signal)
      for (const [queryIndex, keys] of runs.entries()) {
        // An isolated two-character match is a fallback when the same query
        // also found full-text matches. Keep its full weight for short queries.
        const voteWeight = channel === 'short' && lexicalRuns[queryIndex].result.keyword.length ? SHORT_MATCH_WEIGHT : weight
        keys.forEach((key, index) => {
          const contribution = voteWeight / (RRF_K + index)
          if (contribution > (strongest.get(key)?.contribution ?? 0))
            strongest.set(key, { key, channel, queryIndex, rank: index + 1, index, weight: voteWeight, contribution })
        })
      }
    for (const vote of strongest.values()) {
      scores.set(vote.key, (scores.get(vote.key) ?? 0) + vote.contribution)
      traceVotes?.push(vote)
    }
  }
  // A source/title match routes discovery, but supplies no independent body
  // evidence. Keep it as a soft prior; title-only units remain available after
  // actual content matches rather than winning repeated per-facet RRF votes.
  const titleKeys = new Set(lexical.title)
  for (const key of titleKeys) if (!scores.has(key)) scores.set(key, 0)
  if (trace) {
    trace.emit(
      {
        stage: 'rrf',
        status: 'completed',
        data: {
          constant: RRF_K,
          aggregation: 'best_rank_by_signal',
          votes: traceVotes!,
          scores: [...scores].map(([key, score]) => ({ key, score }))
        }
      },
      Math.max(0, performance.now() - fusionStarted)
    )
    session.assertCurrent()
  }
  const priority = new Set([
    ...(opts.priorityIds?.notes ?? []).map((id) => 'note:' + id),
    ...(opts.priorityIds?.sources ?? []).map((id) => 'source:' + id)
  ])
  const facetMembership = new Map<string, string[]>()
  const addFacet = (key: string, facets: string[]) =>
    facetMembership.set(key, [...new Set([...(facetMembership.get(key) ?? []), ...facets])])
  for (const facet of lexical.facets) for (const key of facet.candidateKeys) addFacet(key, [facet.normalized])
  for (const { job, result } of lexicalRuns)
    for (const key of [...result.keyword, ...result.short, ...result.title, ...result.exact]) addFacet(key, job.facetIds)
  for (const { facetIds, result } of vectorRuns) for (const key of result.keys) addFacet(key, facetIds)
  // The shared subject can match every derived query. With one combined
  // vector query, literal fields need a match to their own terms for coverage.
  const literalFieldTerms = new Map<string, string[]>()
  if (combinedVectorQuery)
    for (const facet of plan.facets) {
      if (!facet.derivedFrom || facet.focus || facet.requiredFields.length !== 1) continue
      const field = facet.requiredFields[0]
      const terms = [...ftsTerms(field), ...shortTerms(field)]
      if (terms.length) literalFieldTerms.set(facet.id, terms)
    }
  const keys = [...scores.keys()]
  const hydrated =
      process.type === 'browser' ? await candidates.hydrateInWorker(keys, callerSignal, searchDeadline) : candidates.hydrate(keys),
    weightStarted = trace ? performance.now() : 0
  const traceWeights: Extract<RetrievalTraceInput, { stage: 'weight' }>['data']['candidates'] | undefined = trace ? [] : undefined
  const metadataByRoot = new Map<string, { learnedAt: number | null; updatedAt: number | null; status: KnowledgeStatus | null }>()
  const evidenceCandidates = hydrated.map(({ key, view, unit }) => {
    const root = view.rootRef.entityType + ':' + view.rootRef.entityId
    let metadata = metadataByRoot.get(root)
    if (!metadata) {
      metadata = session.connection
        .prepare(
          view.rootRef.entityType === 'note'
            ? 'SELECT learned_at learnedAt,edited_at updatedAt,status FROM notes WHERE id=?'
            : 'SELECT COALESCE(published_at,accessed_at) learnedAt,updated_at updatedAt,NULL status FROM sources WHERE id=?'
        )
        .get(view.rootRef.entityId) as NonNullable<typeof metadata>
      metadataByRoot.set(root, metadata)
    }
    const hit: KnowledgeHit = {
      ...selectedContextHit(session, view, unit),
      score: scores.get(key)!,
      ...(priority.has(view.rootRef.entityType + ':' + view.rootRef.entityId) ? { projectSource: true } : {}),
      ...(vector.dist.has(key) && vector.metric === 'cosine' ? { sim: clampSim(1 - vector.dist.get(key)!) } : {}),
      via: vector.dist.has(key) ? (lexicalKeys.has(key) ? 'both' : 'semantic') : 'keyword',
      ...metadata,
      origin: selectedNoteOrigin(session, view, unit)
    }
    const factors = {
      metadata: weight(hit),
      project: hit.projectSource ? 1.1 : 1,
      preferred: prefer === view.rootRef.entityId ? 1.15 : 1,
      title: titleKeys.has(key) ? 1.1 : 1
    }
    const prior = factors.metadata * factors.project * factors.preferred * factors.title
    hit.score = scores.get(key)! * prior
    traceWeights?.push({ key, baseScore: scores.get(key)!, factor: prior, weightedScore: hit.score, factors })
    let facetIds = facetMembership.get(key)
    if (facetIds?.some((id) => literalFieldTerms.has(id))) {
      const text = normalizeLexical(`${hit.heading ?? ''}\n${hit.text}`)
      facetIds = facetIds.filter((id) => {
        const terms = literalFieldTerms.get(id)
        return !terms || terms.some((term) => text.includes(term))
      })
      facetMembership.set(key, facetIds)
    }
    return { key, score: hit.score, value: hit, prior, facetIds }
  })
  if (trace) {
    trace.emit(
      { stage: 'weight', status: 'completed', data: { candidates: traceWeights! } },
      Math.max(0, performance.now() - weightStarted)
    )
    session.assertCurrent()
  }
  const groupStarted = trace ? performance.now() : 0
  const grouped = await groupEvidence(evidenceCandidates, [], {
    assertCurrent: () => session.assertCurrent(),
    signal: callerSignal,
    deadline: opts.deadline
  })
  const distinct = foldEvidenceCopies(evidenceCandidates)
  const groupingMs = trace ? performance.now() - groupStarted : 0
  const rerankStarted = trace ? performance.now() : 0
  const candidateRoots = new Set(distinct.representatives.map(({ value }) => value.parentType + ':' + value.parentId))
  const rerankRoots = new Map(
    session.bindings
      .map((binding) => [binding.rootRef.entityType + ':' + binding.rootRef.entityId, binding] as const)
      .filter(([key]) => candidateRoots.has(key))
  )
  const rerankBindings = [...rerankRoots.values()]
  const rerankOwner = {
    deadline: opts.deadline === undefined ? undefined : opts.deadline - RETURN_RESERVE_MS / 2,
    signal: callerSignal,
    assertCurrent: () => session.assertCurrent(),
    authorize: () => rerankBindings.length === candidateRoots.size && session.authorizeLocalReranking(rerankBindings)
  }
  const reranked =
    opts.reranker || usesFixedRetrievalProfile(session)
      ? await rerankEvidence(originalQuery, distinct.representatives, { ...rerankOwner, lease: opts.reranker })
      : await rerankInstalledEvidence(originalQuery, distinct.representatives, rerankOwner)
  if (trace) {
    trace.emit(
      {
        stage: 'rerank',
        status: reranked.status.state === 'available' ? 'completed' : 'unavailable',
        data: {
          state: reranked.status.state,
          profileHash: reranked.status.state === 'available' ? reranked.status.profileHash : null,
          calibrationHash: reranked.status.state === 'available' ? reranked.status.calibrationHash : null,
          candidates: reranked.status.state === 'available' ? reranked.candidates.map(({ key, score }) => ({ key, score })) : null,
          reasonCodes: reranked.status.state === 'available' ? [] : [reranked.status.reasonCode]
        }
      },
      Math.max(0, performance.now() - rerankStarted)
    )
    session.assertCurrent()
  }
  const selectionStarted = capture ? performance.now() : 0
  let selectionCandidates = reranked.candidates
  if (reranked.status.state === 'available') {
    // Apply calibrated relevance to the retrieval score that already includes
    // source priors. This preserves a routing-only candidate's zero vote and
    // keeps the model scores independently observable in the rerank trace.
    const relevance = new Map(reranked.rawScores.map(({ key, rankScore }) => [key, rankScore]))
    selectionCandidates = distinct.representatives.map((candidate) => {
      const score = candidate.score * relevance.get(candidate.key)!
      return { ...candidate, score, value: { ...candidate.value, score } }
    })
  }
  const subquestionIds = new Set(
    opts.includeFollowingPassages && lexical.exact.length
      ? plan.facets.filter((facet) => facet.required && facet.derivedFrom && !facet.focus).map((facet) => facet.id)
      : []
  )
  const passages =
    subquestionIds.size > 1
      ? followingPassages(
          hydrated,
          lexical.facets,
          lexicalRuns
            .filter(({ job, result }) => result.keyword.length && job.facetIds.some((id) => subquestionIds.has(id)))
            .map(({ job, result }) => ({ query: job.query, keys: result.keyword }))
        )
      : undefined
  const selection = selectEvidence(
    selectionCandidates,
    limit,
    [...lexical.facets.map((facet) => facet.normalized), ...plan.facets.filter((facet) => facet.required).map((facet) => facet.id)],
    {
      facetTiers: [lexical.facets.map((facet) => facet.normalized), plan.facets.filter((facet) => facet.focus).map((facet) => facet.id)],
      followingPassages: passages
    }
  )
  const selected = selection.selected
  if (capture) {
    const facts = { strategyVersion: selection.strategyVersion, budget: limit, facets: selection.facets }
    capture.emit(
      trace
        ? {
            stage: 'selection',
            status: 'completed',
            data: {
              ...facts,
              selected: selection.selectedKeys.map((key, i) => ({ key, rank: i + 1 })),
              omitted: selection.omitted
            }
          }
        : { stage: 'selection_summary', status: 'completed', data: { ...facts, selectedCount: selected.length } },
      Math.max(0, performance.now() - selectionStarted)
    )
    session.assertCurrent()
  }
  const returnedKeys = new Set(selection.selectedKeys)
  for (const group of grouped.groups) for (const member of group.members) member.selected = returnedKeys.has(member.key)
  if (trace) {
    trace.emit(
      {
        stage: 'dedup',
        status: grouped.state === 'partial' ? 'partial' : 'completed',
        data: {
          state: grouped.state,
          groups: grouped.groups.map((group) => ({
            id: group.id,
            kind: group.kind,
            method: group.method,
            members: group.members.map(({ key, selected }) => ({ key, selected }))
          })),
          eliminatedKeys: distinct.eliminatedKeys,
          reasonCodes: grouped.reasonCode ? [grouped.reasonCode] : []
        }
      },
      Math.max(0, groupingMs)
    )
    session.assertCurrent()
  }
  // No anonymous ordinal neighbor concatenation or live doc re-embedding: each
  // returned unit retains its own complete spans and selected version.
  callerSignal?.throwIfAborted()
  session.assertCurrent()
  const lexicalFacets = lexical.facets.map(({ candidateKeys, ...facet }) => {
      const returnedEvidenceCount = candidateKeys.filter((key) => returnedKeys.has(key)).length,
        reasonCode =
          facet.state === 'unhandled'
            ? 'EXACT_FACET_UNHANDLED'
            : facet.state === 'partial'
              ? 'LEXICAL_INDEX_INPUT_UNAVAILABLE'
              : facet.candidateCount && !returnedEvidenceCount
                ? 'EXACT_FACET_NOT_RETURNED'
                : undefined
      return { ...facet, returnedEvidenceCount, ...(reasonCode ? { reasonCode } : {}) }
    }),
    facetReasons = [...new Set(lexicalFacets.flatMap((facet) => (facet.reasonCode ? [facet.reasonCode] : [])))]
  const queryFacets = plan.facets.map((facet) => {
    const handled = lexicalRuns.some((run) => run.job.facetIds.includes(facet.id)),
      unhandled =
        !handled ||
        (!!focus && !focus.has(facet.id)) ||
        schedule.unhandledFacetIds.includes(facet.id) ||
        omittedJobs.some((job) => job.facetIds.includes(facet.id)),
      candidateKeys = [...facetMembership].filter(([, ids]) => ids.includes(facet.id)).map(([key]) => key)
    return {
      id: facet.id,
      lexical: unhandled ? (handled ? ('partial' as const) : ('unhandled' as const)) : ('searched' as const),
      vector: vectorRuns.some((run) => run.result.qv && run.facetIds.includes(facet.id))
        ? ('searched' as const)
        : vectorJobs.some((job) => job.facetIds.includes(facet.id))
          ? ('unavailable' as const)
          : ('unhandled' as const),
      candidateCount: candidateKeys.length,
      returnedEvidenceCount: candidateKeys.filter((key) => returnedKeys.has(key)).length
    }
  })
  const queryReasons = [
    ...(schedule.unhandledFacetIds.length ||
    omittedJobs.some((job) => job.facetIds.length) ||
    queryFacets.some((facet) => facet.lexical === 'unhandled')
      ? ['QUERY_FACET_UNHANDLED']
      : []),
    ...(schedule.unhandledAuxiliary || omittedJobs.some((job) => !job.facetIds.length) ? ['QUERY_VARIANT_UNHANDLED'] : []),
    ...(queryFacets.some(
      (facet) => facet.candidateCount && !facet.returnedEvidenceCount && plan.facets.find((f) => f.id === facet.id)?.required
    )
      ? ['QUERY_FACET_NOT_RETURNED']
      : [])
  ]
  const deadlineExhausted = searchRemaining() <= 0
  missing ||= facetReasons.length > 0 || queryReasons.length > 0 || deadlineExhausted
  const result: RetrievalResult = {
    hits: selected,
    evidenceGroups: grouped.groups,
    grouping: { state: grouped.state, ...(grouped.reasonCode ? { reasonCode: grouped.reasonCode } : {}) },
    reranker: reranked.status,
    queryFacets,
    availability: missing ? 'partial' : 'ready',
    method: vectorExecuted ? 'hybrid' : 'lexical',
    reasonCodes: [
      ...(candidates.unavailable.length || candidates.unindexedMembers ? ['SELECTED_MEMBERS_UNAVAILABLE'] : []),
      ...lexical.reasonCodes,
      ...facetReasons,
      ...queryReasons,
      ...plan.reasonCodes,
      ...(deadlineExhausted ? ['RETRIEVAL_DEADLINE_EXHAUSTED'] : []),
      ...(lexicalInvalid ? ['LEXICAL_INDEX_INPUT_UNAVAILABLE'] : []),
      ...(!vectorExecuted ? [vectorReason] : []),
      ...(reranked.status.state === 'reranker_unavailable' ? [reranked.status.reasonCode] : [])
    ],
    ...(lexicalFacets.length ? { lexicalFacets } : {})
  }
  if (opts.focusFacetIds?.length) {
    capture?.emit(
      {
        stage: 'supplement',
        status: result.availability === 'partial' ? 'partial' : 'completed',
        data: {
          phase: 'finished',
          facetIds: [...opts.focusFacetIds],
          budget: limit,
          returnedCount: result.hits.length,
          reasonCodes: result.reasonCodes
        }
      },
      Math.max(0, performance.now() - supplementStarted)
    )
    if (capture) session.assertCurrent()
  }
  return result
}
