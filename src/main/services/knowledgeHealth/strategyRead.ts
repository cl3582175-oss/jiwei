import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import { sameSource, SourceRefSchema, type SourceRef, type BudgetSchema } from '@shared/ragCore'
import {
  StrategyVersionRefSchema,
  StrategyQueryBudgetSchema,
  type StrategyVersionRef,
  type StrategyQueryResult
} from '@shared/knowledgeStrategies'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import type { DurableRequestReaderInput } from '../ai/requestReader'
import type { RequestReadSession } from '../ai/requestReadSession'
import { readQueryEmbeddingInvocation, type QueryEmbeddingInvocation } from '../ai/embedding'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { captureOriginal } from './sourceInput'
import { jobConfigurationHash } from './jobInput'
import { assertPublicLocalPreviewRoot } from './previewPolicy'
import { nativeObservationRevisionCurrent } from './nativeObservationInput'
import { strategySelectionVisible } from './strategyVisibility'

declare const strategyReadBrand: unique symbol
type Budget = z.infer<typeof BudgetSchema>
export interface StrategyReadLease {
  readonly [strategyReadBrand]: true
}
type BudgetOwner = { budget: Budget; calls: number; tokens: number; consumed: WeakSet<QueryEmbeddingInvocation> }
type Owner = {
  opened: OpenedRepresentationVault
  actor: string
  root: SourceRef
  selection: StrategyVersionRef
  manifestHash: string
  configurationHash: string
  policyEpoch: number
  original: Awaited<ReturnType<typeof captureOriginal>>
  signal: AbortSignal
  budget: BudgetOwner
  released: boolean
}
const owners = new WeakMap<StrategyReadLease, Owner>(),
  hash = (value: unknown) => payloadHash(JSON.stringify(value))
function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw new Error(signal.reason?.name === 'TimeoutError' ? 'READ_TIMEOUT' : 'CANCELED')
}
function manifest(opened: OpenedRepresentationVault, selection: StrategyVersionRef, root: SourceRef) {
  if (!selection.manifestId) throw new Error('UNSUPPORTED')
  const stored = new RepresentationStore(opened).getManifest({ vaultId: opened.vaultId, id: selection.manifestId }),
    member = stored.roots.find((member) => member.rootType === root.entityType && member.rootId === root.entityId)
  if (member?.revisionId !== selection.revisionId) throw new Error('INVALID_INPUT')
  // Activation/publishing state is not content identity; a pinned older
  // manifest keeps its exact members when the active pointer changes.
  const { state: _state, ...immutable } = stored
  return immutable
}
function current(lease: StrategyReadLease) {
  const owner = owners.get(lease)
  if (!owner || owner.released) throw new Error('STRATEGY_READ_UNOWNED')
  const { opened, root } = owner
  checkSignal(owner.signal)
  if (getSqlite() !== opened.connection || !opened.connection.open) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const access = createKnowledgeAccess(opened.connection, opened.vaultId)
  if (
    access.policyStamp().epoch !== owner.policyEpoch ||
    access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' }, conversationId: null }).decision !== 'allowed'
  )
    throw new Error('RESTRICTED')
  owner.original.assertCurrent()
  if (!strategySelectionVisible(opened.connection, owner.actor, root, owner.selection)) throw new Error('RESTRICTED')
  if (!nativeObservationRevisionCurrent(opened, root, owner.selection.revisionId)) throw new Error('STALE_INPUT')
  if (
    hash(manifest(opened, owner.selection, root)) !== owner.manifestHash ||
    jobConfigurationHash(opened.connection) !== owner.configurationHash
  )
    throw new Error('STALE_INPUT')
  return owner
}
export function assertStrategyReadRequest(
  lease: StrategyReadLease,
  opened: OpenedRepresentationVault,
  input: DurableRequestReaderInput,
  allowNarrowing = false
) {
  const owner = current(lease),
    scope = input.requestedHardScope
  if (
    owner.opened.connection !== opened.connection ||
    owner.opened.vaultId !== opened.vaultId ||
    input.conversationId !== null ||
    input.purpose !== 'semantic_judgment' ||
    input.sink.type !== 'local' ||
    input.queryEmbeddingSink !== null ||
    input.constraints.length ||
    scope === null ||
    scope.some((root) => !sameSource(root, owner.root)) ||
    (!allowNarrowing && scope.length !== 1)
  )
    throw new Error('RESTRICTED')
  return freeze({ manifestId: owner.selection.manifestId!, revisionId: owner.selection.revisionId })
}
export function consumeStrategyQueryEmbedding(lease: StrategyReadLease, reader: RequestReadSession, handle: QueryEmbeddingInvocation) {
  const owner = current(lease),
    actual = readQueryEmbeddingInvocation(handle, reader),
    selected = manifest(owner.opened, owner.selection, owner.root),
    budget = owner.budget,
    profile = owner.opened.connection.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(actual.profileId) as
      { profile: string; profile_hash: string } | undefined
  assertStrategyReadRequest(lease, owner.opened, {
    conversationId: reader.conversationId,
    requestedHardScope: reader.requestedScope.hardScope,
    purpose: 'semantic_judgment',
    sink: { type: 'local' },
    queryEmbeddingSink: null,
    constraints: []
  })
  if (
    budget.consumed.has(handle) ||
    actual.sink !== 'local' ||
    actual.status !== 'prepared' ||
    actual.vaultId !== owner.opened.vaultId ||
    actual.manifestId !== selected.ref.id ||
    actual.profileId !== selected.embeddingProfileId ||
    actual.compatibilityEpoch !== selected.compatibilityEpoch ||
    actual.requestId !== reader.requestId ||
    actual.scopeHash !== reader.scopeHash ||
    !profile ||
    profile.profile_hash !== actual.profileHash ||
    payloadHash(profile.profile) !== actual.profileHash
  )
    throw new Error('STRATEGY_QUERY_INVOCATION_UNVERIFIED')
  if (budget.calls + 1 > budget.budget.maxModelCalls || budget.tokens + actual.inputTokens > budget.budget.maxTokens)
    throw new Error('RESOURCE_LIMIT')
  budget.calls++
  budget.tokens += actual.inputTokens
  budget.consumed.add(handle)
}
/** Only the actual same-original comparison owner creates these transient
 * capabilities. No serialized manifest, recipe or caller callback is a grant. */
export async function captureStrategyReaders(
  opened: OpenedRepresentationVault,
  actor: string,
  root: SourceRef,
  selections: readonly StrategyVersionRef[],
  budget: Budget,
  ownerSignal?: AbortSignal
) {
  root = freeze(SourceRefSchema.parse(root))
  selections = freeze(selections.map((selection) => StrategyVersionRefSchema.parse(selection)))
  budget = freeze(StrategyQueryBudgetSchema.parse(budget))
  if (getSqlite() !== opened.connection || root.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  assertPublicLocalPreviewRoot(opened.connection, opened.vaultId, root)
  const timeout = AbortSignal.timeout(budget.maxDurationMs),
    signal = ownerSignal ? AbortSignal.any([timeout, ownerSignal]) : timeout,
    access = createKnowledgeAccess(opened.connection, opened.vaultId),
    epoch = access.policyStamp().epoch,
    configuration = jobConfigurationHash(opened.connection)
  if (
    access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' }, conversationId: null }).decision !== 'allowed'
  )
    throw new Error('RESTRICTED')
  checkSignal(signal)
  let original: Awaited<ReturnType<typeof captureOriginal>>
  try {
    original = await captureOriginal(opened, root, signal)
  } catch (error) {
    checkSignal(signal)
    throw error
  }
  checkSignal(signal)
  const budgetOwner: BudgetOwner = { budget, calls: 0, tokens: 0, consumed: new WeakSet() },
    leases: StrategyReadLease[] = []
  const release = () => {
    for (const lease of leases) {
      const owner = owners.get(lease)
      if (owner) owner.released = true
      owners.delete(lease)
    }
  }
  try {
    for (const selection of selections) {
      const stored = manifest(opened, selection, root),
        row = opened.connection
          .prepare(
            `SELECT r.source_epoch,a.snapshot_hash,a.source_ir_payload_id FROM representation_revisions r
        JOIN parser_artifacts a ON a.revision_id=r.id WHERE r.id=?`
          )
          .get(selection.revisionId) as
          | {
              source_epoch: number
              snapshot_hash: string
              source_ir_payload_id: string | null
            }
          | undefined
      if (!row?.source_ir_payload_id) throw new Error('UNSUPPORTED')
      if (row.snapshot_hash !== original.proof.snapshotHash || row.source_epoch !== original.proof.sourceEpoch)
        throw new Error('STALE_INPUT')
      const lease = Object.freeze(
        Object.defineProperty(Object.create(null), 'toJSON', {
          value() {
            throw new Error('STRATEGY_READ_NOT_SERIALIZABLE')
          }
        })
      ) as StrategyReadLease
      owners.set(lease, {
        opened,
        actor,
        root,
        selection,
        manifestHash: hash(stored),
        configurationHash: configuration,
        policyEpoch: epoch,
        original,
        signal,
        budget: budgetOwner,
        released: false
      })
      leases.push(lease)
      current(lease)
    }
  } catch (error) {
    release()
    throw error
  }
  return {
    leases,
    signal,
    assertCurrent() {
      for (const lease of leases) current(lease)
    },
    release
  }
}
export async function compareStrategyQueries(
  opened: OpenedRepresentationVault,
  actor: string,
  root: SourceRef,
  selections: readonly [StrategyVersionRef, StrategyVersionRef],
  query: string,
  budget: Budget,
  ownerSignal?: AbortSignal
) {
  const capture = await captureStrategyReaders(opened, actor, root, selections, budget, ownerSignal),
    [{ createRequestReadSession }, { retrieve }, { readQueryEmbeddingObservation }] = await Promise.all([
      import('../ai/requestReadSession'),
      import('../ai/retrieve'),
      import('../ai/embedding')
    ]),
    sessions: RequestReadSession[] = [],
    results: StrategyQueryResult[] = []
  const unknown = (reasonCode: string) => ({ state: 'unknown' as const, value: null, reasonCode })
  try {
    for (const lease of capture.leases)
      sessions.push(
        createRequestReadSession(
          opened,
          {
            conversationId: null,
            requestedHardScope: [root],
            currentSupplements: [],
            purpose: 'semantic_judgment',
            sink: { type: 'local' },
            queryEmbeddingSink: null,
            constraints: []
          },
          { fixedStrategy: lease, signal: capture.signal, query: { text: query, ref: uuidv7() } }
        )
      )
    for (const session of sessions) {
      capture.assertCurrent()
      const events: import('@shared/retrievalDiagnostics').RetrievalTraceEvent[] = [],
        result = await retrieve(query, { type: 'all' }, 8, {}, undefined, undefined, {
          readSession: session,
          signal: capture.signal,
          traceSink: { emit: (event) => events.push(event) }
        }),
        calls = readQueryEmbeddingObservation(session),
        complete = result.trace?.captureState === 'emitted' && result.trace.emittedEvents === events.length,
        blocked = !complete || ['not_ready', 'skipped'].includes(result.availability)
      capture.assertCurrent()
      session.assertCurrent()
      results.push({
        state: blocked ? 'blocked' : result.availability === 'partial' ? 'partial' : 'complete',
        availability: result.availability,
        method: result.method,
        reasonCodes: complete ? result.reasonCodes : ['TRACE_INCOMPLETE'],
        hits: result.hits.map((hit, index) => {
          const chars = [...hit.text],
            spans = hit.evidence?.nativeRefs ?? []
          return {
            rank: index + 1,
            unitId: hit.evidence?.unitId ?? null,
            textPreview: chars.slice(0, 4000).join(''),
            previewComplete: chars.length <= 4000,
            spans: spans.slice(0, 12),
            spanN: spans.length
          }
        }),
        hitN: complete ? { state: 'known', value: result.hits.length, unit: 'hits' } : unknown('TRACE_INCOMPLETE'),
        queryModelCalls:
          calls.state === 'complete'
            ? { state: 'known', value: calls.physicalInvocationCount!, unit: 'invocations' }
            : unknown('MODEL_CALLS_UNOBSERVED'),
        queryInputTokens:
          calls.state === 'complete' ? { state: 'known', value: calls.inputTokens!, unit: 'tokens' } : unknown('MODEL_CALLS_UNOBSERVED')
      })
    }
    capture.assertCurrent()
    return {
      kind: 'local_retrieval_diagnostic' as const,
      left: results[0],
      right: results[1],
      actualModelUsd: results.every((result) => result.queryModelCalls.state === 'known' && result.queryModelCalls.value === 0)
        ? { state: 'known' as const, value: 0, unit: 'USD' }
        : unknown('ACTUAL_MODEL_COST_NOT_BOUND')
    }
  } catch (error) {
    checkSignal(capture.signal)
    capture.assertCurrent()
    throw error
  } finally {
    for (const session of sessions) session.release()
    capture.release()
  }
}
