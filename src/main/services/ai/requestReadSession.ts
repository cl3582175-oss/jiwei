import { v7 as uuidv7 } from 'uuid'
import { setImmediate } from 'node:timers/promises'
import { dirname } from 'node:path'
import { realpathSync } from 'node:fs'
import type { SourceRef, AuthorizationContext, QueryPlan, EvidenceDependencyGraph } from '@shared/ragCore'
import { SourceRefSchema } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { observeKnowledgeLifetime } from '../knowledgeHealth/lifecycle'
import type { DocJSON, Note, Proposal } from '@shared/types'
import type { ProposalInput } from '@shared/schemas'
import { assertKnowledgeConnection, knowledgeConnectionIdentity } from '../../db/knowledgeConnection'
import { payloadHash, payloadScopeKey } from '../../db/derivedPayloads'
import {
  prepareRepresentationMetadataValidation,
  readRetrievalDataStamp,
  representationReaderPinVersion
} from '../../db/representationMetadata'
import { readBootConfig } from '../../lib/config'
import { createKnowledgeAccess, type AccessRequest, type PolicyStamp, type VisibleRootMetadata } from '../knowledgeHealth/access'
import {
  captureKnowledgeAdmission,
  openKnowledgeReadSnapshot,
  withRegisteredKnowledgeAdmission,
  withRegisteredKnowledgeRead
} from '../knowledgeHealth/vault'
import type { RepresentationMetadataRequest } from '../../../worker/evidenceChunks'
import { captureOpenedSourceText } from '../segments'
import { captureOpenedNoteText } from '../noteState'
import { privateSourceAncestorsOf } from '../notePrivacyRead'
import { getSettings } from '../settings'
import {
  NativeSnapshotLimitError,
  NATIVE_SNAPSHOT_MAX_BYTES,
  NATIVE_SNAPSHOT_MAX_UNITS,
  type CapturedNativeText,
  type CapturedAnnotationText
} from '../nativeReadSnapshot'
import { captureOpenedAnnotationText } from '../annotationReadSnapshot'
import { RepresentationStore, type OpenedRepresentationVault, type RevisionRead, type RevisionChunkRead } from './representationStore'
import { createScopePlanner, resolveScopeIntent, requestScopeContextHash, ScopeReadInputSchema } from './scopePlan'
import {
  createDurableRequestReader,
  commitDurableEvaluationChatEvidence,
  type DurableRequestReader,
  type DurableRequestReaderInput,
  type SelectedChunkGroup
} from './requestReader'
import { freeze } from './representationEncoding'
import { prepareQuery, resolveQueryScope, bindQueryPlan, focusQueryPlan, type QueryInput, type QueryCellFocus } from './queryPlan'
import { normalizeLexical } from '../../lib/lexical'
import type { RetrievalTraceSink } from './retrievalTrace'
import { addEvidenceDependencyGraphs } from '../../lib/evidenceDependencyState'
import { readNoteState } from '../noteState'
import type { JobExecutionLease } from '../jobExecutionAuthority'
import {
  assertEvaluationChatStreamLifetime,
  assertEvaluationReadRequest,
  writeEvaluationChatEvidence,
  consumeEvaluationQueryEmbedding,
  type EvaluationCellLease,
  type EvaluationChatEvidenceInput
} from '../knowledgeHealth/evaluationExecution'
import type { QueryEmbeddingInvocation } from './embedding'
import type { CloudEmbeddingQuote } from './cloudEmbedding'
import { assertStrategyReadRequest, consumeStrategyQueryEmbedding, type StrategyReadLease } from '../knowledgeHealth/strategyRead'
import { chatStorage } from './chatStorage'

const key = (root: { vaultId: string; entityType: string; entityId: string }): string =>
  JSON.stringify([root.vaultId, root.entityType, root.entityId])
export interface ReadSessionInput extends DurableRequestReaderInput {
  /** Deliberate native/original supplements chosen at the outer business boundary.
   * This narrows capture intent; it is never an authorization or fallback list. */
  currentSupplements: SourceRef[]
}
export type RootReadBinding =
  | { kind: 'durable_manifest'; rootRef: SourceRef; manifestId: string; revisionId: string }
  | {
      kind: 'transient_snapshot'
      rootRef: SourceRef
      requestId: string
      snapshotId: string
      textSnapshotHash: string
      originalHash: string | null
      nativeStateHash: string | null
      provenance: CapturedNativeText['provenance'] | 'captured_annotation_state'
      coverage: CapturedNativeText['coverage']
    }
export type RequestRootRead =
  | {
      kind: 'durable_manifest'
      binding: Extract<RootReadBinding, { kind: 'durable_manifest' }>
      metadata: VisibleRootMetadata
      revision: RevisionRead
    }
  | {
      kind: 'transient_snapshot'
      binding: Extract<RootReadBinding, { kind: 'transient_snapshot' }>
      metadata: VisibleRootMetadata
      snapshot: CapturedNativeText
    }
export interface RequestChunkRead {
  kind: 'durable_manifest'
  binding: Extract<RootReadBinding, { kind: 'durable_manifest' }>
  metadata: VisibleRootMetadata
  revision: RevisionChunkRead
}
export interface RequestAnnotationRead {
  binding: Extract<RootReadBinding, { kind: 'transient_snapshot' }>
  metadata: VisibleRootMetadata
  annotations: readonly CapturedAnnotationText[]
}
export interface RequestReadSession {
  readonly connection: OpenedRepresentationVault['connection']
  readonly requestId: string
  readonly vaultId: string
  readonly conversationId: string | null
  /** Actual caller narrowing, captured before query resolution. Never inferred from a scope hash. */
  readonly requestedScope: { vaultId: string; hardScope: SourceRef[] | null; conversationId: string | null; projectId: string | null }
  readonly scopeContextHash: string
  readonly scopeHash: string
  readonly queryPlan: QueryPlan | null
  readonly queryInput: QueryInput | null
  readonly queryFocusFacetIds: readonly string[] | null
  readonly bindings: readonly RootReadBinding[]
  /** Separate current comment views; they never substitute selected original text. */
  readonly annotationBindings: readonly Extract<RootReadBinding, { kind: 'transient_snapshot' }>[]
  readonly unavailable: readonly { rootRef: SourceRef; reasonCode: string }[]
  readonly narrowed: boolean
  readonly emptyScope: boolean
  readonly domainRoots: readonly SourceRef[]
  readonly emptyDomain: boolean
  readonly durableStatus: 'selected' | 'unavailable'
  readonly durable: DurableRequestReader | null
  readonly evaluationCloudEmbeddingQuote: Readonly<CloudEmbeddingQuote> | null
  readonly released: boolean
  readonly retainedBytes: number
  readonly signal?: AbortSignal
  readonly traceSink?: RetrievalTraceSink
  assertCurrent(): void
  readRoot(root: SourceRef): RequestRootRead
  readAnnotations(root: SourceRef): RequestAnnotationRead
  readChunks(root: SourceRef, chunkIds: readonly string[]): RequestChunkRead
  readChunkGroups(groups: readonly SelectedChunkGroup[]): RequestChunkRead[]
  authorize(root: SourceRef, purpose: AuthorizationContext['purpose'], sink: AuthorizationContext['sink']): AuthorizationContext
  authorizeLocalReranking(bindings: readonly RootReadBinding[]): boolean
  authorizeQuery(sink: AuthorizationContext['sink']): { allowed: boolean; reasonCode: string }
  authorizeWorkGenerationQuery(sink: AuthorizationContext['sink'], lease: JobExecutionLease): { allowed: boolean; reasonCode: string }
  authorizeEvaluationGenerationQuery(
    sink: AuthorizationContext['sink'],
    lease: EvaluationCellLease
  ): { allowed: boolean; reasonCode: string }
  release(): void
}
type NoteCreation = { title: string; doc: DocJSON; sourceIds: string[]; evidenceDependencies?: EvidenceDependencyGraph }
const noteCreators = new WeakMap<RequestReadSession, (input: NoteCreation) => Promise<Note>>()
type ProposalCreation = { input: Omit<ProposalInput, 'conversationId'>; evidenceDependencies: EvidenceDependencyGraph }
const proposalCreators = new WeakMap<RequestReadSession, (creation: ProposalCreation) => Promise<Proposal>>()
const evaluationEvidenceWriters = new WeakMap<
  RequestReadSession,
  (lease: EvaluationCellLease, input: EvaluationChatEvidenceInput) => void
>()
const evaluationQueryEmbeddingReservers = new WeakMap<RequestReadSession, (invocation: QueryEmbeddingInvocation) => void>()
/** Evaluation and frozen strategy readers choose their own model profiles. */
export function usesFixedRetrievalProfile(session: RequestReadSession): boolean {
  return evaluationQueryEmbeddingReservers.has(session)
}
/** Main-only actual embedding producer bridge. An ordinary reader is still
 * governed by its existing embedding owner; evaluation readers additionally
 * reserve their real frozen cell budget before the local invocation. */
export function reserveReadSessionQueryEmbedding(session: RequestReadSession, invocation: QueryEmbeddingInvocation): void {
  assertOwnedReadSession(session)
  evaluationQueryEmbeddingReservers.get(session)?.(invocation)
}
/** The actual evaluation assistant evidence write and its owned read continuity.
 * No callbacks, arbitrary context patch, epoch or serialized grant is accepted. */
export function commitEvaluationChatEvidence(
  session: RequestReadSession,
  lease: EvaluationCellLease,
  input: EvaluationChatEvidenceInput
): void {
  const write = evaluationEvidenceWriters.get(session)
  if (!write) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
  write(lease, input)
}
/** Concrete main-owned proposal persistence, never a caller-supplied mutation. */
export async function createProposalFromReadSession(
  session: RequestReadSession,
  input: Omit<ProposalInput, 'conversationId'>,
  evidenceDependencies: EvidenceDependencyGraph
): Promise<Proposal> {
  const create = proposalCreators.get(session)
  if (!create) throw new Error('UNOWNED_READ_SESSION')
  return create({ input: structuredClone(input), evidenceDependencies })
}
/** Main-only actual mutation owner: no caller callback, epoch, confirmation flag,
 * serialized receipt or replacement inputs can authorize a policy transition. */
export async function createNoteFromReadSession(session: RequestReadSession, input: NoteCreation): Promise<Note> {
  const create = noteCreators.get(session)
  if (!create) throw new Error('UNOWNED_READ_SESSION')
  return create(input)
}
const owned = new WeakSet<RequestReadSession>()
const originChecks = new WeakMap<RequestReadSession, () => void>()
const streamChecks = new WeakMap<RequestReadSession, () => void>()
type LookupLexicalSnapshot = {
  scopes: ReadonlyMap<string, string>
  normalizedTitle?: (root: SourceRef) => string | undefined
}
const lookupLexicalSnapshots = new WeakMap<RequestReadSession, () => LookupLexicalSnapshot | null>()
type CorpusBindingProof = {
  stamp: string
  expiresAt: number
  allowFixture: boolean
  scopes?: ReadonlyMap<string, string>
}
// The scope planner shares this immutable member array only for the same
// committed lookup plan. Reader pin ownership stays with each session.
const checkedLookupBindings = new WeakMap<DurableRequestReader['scope']['members'], CorpusBindingProof>()
const checkedLibraryMetadata = new WeakMap<
  OpenedRepresentationVault['connection'],
  { vaultId: string; items: readonly VisibleRootMetadata[]; admissionCurrent: () => boolean }
>()
const normalizedLookupTitles = new WeakMap<readonly VisibleRootMetadata[], ReadonlyMap<string, string>>()
const titleKey = ({ entityType, entityId }: SourceRef) => entityType + ':' + entityId
type PreparedLookup = {
  check(): void
  intent: ReturnType<typeof resolveScopeIntent>
  metadata: readonly VisibleRootMetadata[]
  queryIntent: ReturnType<typeof prepareQuery>
  queryResolution: ReturnType<typeof resolveQueryScope>
}
const preparedLookups = new WeakMap<ReadSessionInput, PreparedLookup>()

type ReadAccess = ReturnType<typeof createKnowledgeAccess>

function storedScopeForRead(access: ReadAccess, request: AccessRequest, policy: PolicyStamp, revisionId: string) {
  const scope = access.storedReadScope(request, revisionId)
  if (scope) return scope
  const authorization = access.authorize(request, policy)
  if (authorization.decision !== 'allowed') throw new Error(authorization.reasonCode)
  throw new Error('STORED_INPUT_UNAUTHORIZED')
}

function visibleLookupMetadata(
  access: ReadAccess,
  refs: readonly SourceRef[] | null,
  conversationId: string | null
): VisibleRootMetadata[] {
  return refs === null
    ? access.listMetadata(conversationId).items
    : refs.flatMap((root) => {
        const item = access.visibleMetadata(root, conversationId)
        return item ? [item] : []
      })
}

function authorizeMetadata(
  access: ReadAccess,
  input: DurableRequestReaderInput,
  policy: PolicyStamp,
  visible: VisibleRootMetadata[],
  include?: (root: SourceRef) => boolean
) {
  let hasExpiringAuthorization = false
  const items = visible.filter(({ rootRef }) => {
    if (include && !include(rootRef)) return false
    const authorization = access.authorize(
      { rootRef, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink },
      policy
    )
    hasExpiringAuthorization ||= authorization.retention.expiresAt !== null
    return authorization.decision === 'allowed'
  })
  return { items, hasExpiringAuthorization }
}

/** Prepare the real local request in bounded registered reads, then commit
 * its ordinary reader pin. A changed data version discards the preparation. */
export async function createLookupReadSession(
  opened: OpenedRepresentationVault,
  raw: ReadSessionInput,
  query: QueryInput,
  signal?: AbortSignal
): Promise<RequestReadSession> {
  const { connection, vaultId } = opened
  const input = structuredClone(raw),
    queryInput = freeze(structuredClone(query))
  const { currentSupplements, ...rawReadInput } = input
  const readInput = ScopeReadInputSchema.parse(rawReadInput)
  if (
    currentSupplements.length ||
    readInput.conversationId !== null ||
    readInput.purpose !== 'semantic_judgment' ||
    readInput.sink.type !== 'local' ||
    readInput.queryEmbeddingSink !== null
  )
    throw new Error('LOOKUP_SCOPE_REQUIRED')
  signal?.throwIfAborted()
  let previousDigest: string | undefined
  const retryDeadline = performance.now() + 5_000
  for (let attempt = 0; ; attempt++) {
    const validation = prepareRepresentationMetadataValidation(connection)
    if (!validation) break
    const { runInWorker } = await import('../jobs')
    const request: RepresentationMetadataRequest = {
      file: knowledgeConnectionIdentity(connection),
      previousDigest: previousDigest ?? validation.previousDigest
    }
    const digest = await runInWorker<string>('representationMetadata', request, undefined, signal)
    signal?.throwIfAborted()
    if (getSqlite() !== connection) throw new Error('KNOWLEDGE_READ_CHANGED')
    if (validation.retain(digest, attempt < 2 ? retryDeadline : undefined)) break
    // The worker checked a committed snapshot. A fresh fingerprint may reuse
    // that structural check before the reader acquires any authority or pin.
    previousDigest = digest
  }
  const snapshot = openKnowledgeReadSnapshot(connection, vaultId)
  const options = { query: queryInput, signal, reuseStableCorpus: true as const }
  if (!snapshot) return createRequestReadSession(opened, input, options)
  const { access, policy, intent, active } = snapshot.read(() => {
    const access = createKnowledgeAccess(connection, vaultId)
    return {
      access,
      policy: access.policyStamp(),
      intent: resolveScopeIntent(opened, readInput.requestedHardScope, null),
      active: new RepresentationStore(opened).active()
    }
  })
  const previous = intent.narrowedRefs === null ? checkedLibraryMetadata.get(connection) : undefined
  let metadata: readonly VisibleRootMetadata[]
  if (previous?.vaultId === vaultId && previous.admissionCurrent()) {
    metadata = previous.items
  } else {
    const items: VisibleRootMetadata[] = []
    let hasExpiringAuthorization = false
    const visible = snapshot.read(() => visibleLookupMetadata(access, intent.narrowedRefs, null))
    for (let offset = 0; offset < visible.length; offset += 256) {
      const batch = snapshot.read(() => authorizeMetadata(access, readInput, policy, visible.slice(offset, offset + 256)))
      items.push(...batch.items)
      hasExpiringAuthorization ||= batch.hasExpiringAuthorization
      if (offset + 256 < visible.length) await setImmediate()
      signal?.throwIfAborted()
    }
    metadata = freeze(items)
    if (intent.narrowedRefs === null && !hasExpiringAuthorization)
      checkedLibraryMetadata.set(connection, { vaultId, items: metadata, admissionCurrent: snapshot.current })
  }
  const queryIntent = prepareQuery(queryInput),
    queryResolution = resolveQueryScope(queryIntent, metadata)
  if (active) {
    const scope = await createScopePlanner(opened).prepareLookup(
      {
        ...readInput,
        requestedHardScope: queryResolution.narrowed ? queryResolution.roots : readInput.requestedHardScope,
        manifestId: active.manifest.id
      },
      signal
    )
    snapshot.check()
    if (scope?.roots.length) {
      const previous = checkedLookupBindings.get(scope.members)
      if (!previous || previous.stamp !== snapshot.stamp || previous.allowFixture !== snapshot.allowFixture) {
        const scopes = new Map<string, string>()
        let expiresAt = Infinity
        for (let offset = 0; offset < scope.roots.length; offset += 256) {
          snapshot.read(() => {
            for (const { rootRef, revisionId } of scope.roots.slice(offset, offset + 256)) {
              const stored = storedScopeForRead(
                access,
                { rootRef, conversationId: null, purpose: readInput.purpose, sink: readInput.sink },
                policy,
                revisionId
              )
              expiresAt = Math.min(expiresAt, JSON.parse(stored.lifecycle)[2] ?? Infinity)
              scopes.set(revisionId, payloadScopeKey(stored))
            }
          })
          if (offset + 256 < scope.roots.length) await setImmediate()
          signal?.throwIfAborted()
        }
        checkedLookupBindings.set(scope.members, { stamp: snapshot.stamp, allowFixture: snapshot.allowFixture, expiresAt, scopes })
      }
    }
  }
  await setImmediate()
  signal?.throwIfAborted()
  snapshot.check()
  preparedLookups.set(input, { check: snapshot.check, intent, metadata, queryIntent, queryResolution })
  try {
    return createRequestReadSession(opened, input, options)
  } finally {
    preparedLookups.delete(input)
  }
}

/** Only context-free local lookup readers retain this proof. Read it within
 * the registered candidate snapshot while the same admitted pin is live. */
export function readLookupLexicalSnapshot(session: RequestReadSession): LookupLexicalSnapshot | null {
  return lookupLexicalSnapshots.get(session)?.() ?? null
}
/** Origin/connection identity only. This grants no corpus read, send or source
 * persistence authority after release; metadata owners must authorize anew. */
export function assertReadSessionOrigin(session: RequestReadSession): void {
  const check = originChecks.get(session)
  if (!owned.has(session) || !check) throw new Error('UNOWNED_READ_SESSION')
  check()
}
export function assertOwnedReadSession(session: RequestReadSession): void {
  if (!owned.has(session)) throw new Error('UNOWNED_READ_SESSION')
  session.assertCurrent()
}

/** Checks an already admitted chat reader before emitting an SDK fragment. */
export function assertReadSessionStreamCurrent(session: RequestReadSession): void {
  const check = streamChecks.get(session)
  if (!check) throw new Error('UNOWNED_READ_SESSION')
  check()
}

/** One owned request, composed per root. No transient body is serialized to a
 * manifest/cache/job/pin and no selected durable failure substitutes current rows. */
export function createRequestReadSession(
  opened: OpenedRepresentationVault,
  raw: ReadSessionInput,
  options: {
    signal?: AbortSignal
    maxSnapshotBytes?: number
    query?: QueryInput
    queryFocus?: QueryCellFocus
    traceSink?: RetrievalTraceSink
    /** Additional main-owned immutable inputs must remain authorized at every
     * read/query-embedding boundary, including retrieval retries. */
    inputGuard?: () => void
    /** Context-free lookup owners can reuse a verified, unchanged corpus. */
    reuseStableCorpus?: true
    fixedManifest?: EvaluationCellLease
    fixedStrategy?: StrategyReadLease
  } = {}
): RequestReadSession {
  const { signal } = options
  const prepared = preparedLookups.get(raw)
  prepared?.check()
  options.inputGuard?.()
  const limit = options.maxSnapshotBytes ?? NATIVE_SNAPSHOT_MAX_BYTES
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > NATIVE_SNAPSHOT_MAX_BYTES) throw new NativeSnapshotLimitError()
  const { currentSupplements, ...rawReadInput } = structuredClone(raw)
  const readInput = ScopeReadInputSchema.parse(rawReadInput)
  const input = { ...readInput, currentSupplements },
    { connection, vaultId } = opened
  if (options.fixedManifest && options.fixedStrategy) throw new Error('RESTRICTED')
  const fixed = options.fixedManifest
    ? assertEvaluationReadRequest(options.fixedManifest, opened, readInput)
    : options.fixedStrategy
      ? assertStrategyReadRequest(options.fixedStrategy, opened, readInput)
      : null
  const evaluationCloudEmbeddingQuote = fixed && 'cloudEmbeddingQuote' in fixed ? fixed.cloudEmbeddingQuote : null
  if (fixed && currentSupplements.length) throw new Error('EVALUATION_NATIVE_SUPPLEMENTS_DISABLED')
  const stableCorpus = !fixed && input.purpose === 'semantic_judgment' && input.sink.type === 'local' && input.queryEmbeddingSink === null
  const reuseStableCorpus = options.reuseStableCorpus && stableCorpus && input.conversationId === null && currentSupplements.length === 0
  const queryInput = options.query ? freeze(structuredClone(options.query)) : null
  const queryIntent = prepared?.queryIntent ?? (queryInput ? prepareQuery(queryInput) : null)
  signal?.throwIfAborted()
  const access = createKnowledgeAccess(connection, vaultId)
  let initialPolicy = access.policyStamp()
  const originalPath = assertKnowledgeConnection(connection)
  const assertVault = () => {
    if (assertKnowledgeConnection(connection) !== originalPath) throw new Error('REQUEST_VAULT_CHANGED')
    const configured = readBootConfig().dataDir
    if (configured && realpathSync(configured) !== dirname(originalPath)) throw new Error('REQUEST_VAULT_CHANGED')
  }
  assertVault()
  let durable: DurableRequestReader | null = null
  const releaseDurable = () => durable?.release()
  let releaseResources = () => {}
  try {
    const initialize = () => {
      prepared?.check()
      const store = new RepresentationStore(opened),
        selected = fixed ? { manifest: { vaultId, id: fixed.manifestId } } : store.active(),
        manifestRootKeys =
          selected && (fixed || currentSupplements.length)
            ? new Set(
                store.getManifest(selected.manifest).roots.map((root) => key({ vaultId, entityType: root.rootType, entityId: root.rootId }))
              )
            : null
      const intent = prepared?.intent ?? resolveScopeIntent(opened, input.requestedHardScope, input.conversationId)
      let selectedScope = intent.narrowedRefs === null ? null : new Set(intent.narrowedRefs.map(key))
      // Empty input is different from unbuilt input. Inspect only current
      // metadata through the actual authority; never capture current bodies as
      // an index fallback or interpret an unavailable manifest as zero sources.
      const admissionCurrent = reuseStableCorpus ? captureKnowledgeAdmission(connection, vaultId) : undefined
      const previous = admissionCurrent && intent.narrowedRefs === null ? checkedLibraryMetadata.get(connection) : undefined
      let metadata: readonly VisibleRootMetadata[]
      if (prepared) metadata = prepared.metadata
      else if (previous?.vaultId === vaultId && previous.admissionCurrent()) metadata = previous.items
      else {
        const visible = visibleLookupMetadata(
          access,
          reuseStableCorpus && intent.narrowedRefs ? intent.narrowedRefs : null,
          input.conversationId
        )
        const authorized = authorizeMetadata(
          access,
          readInput,
          initialPolicy,
          visible,
          (root) => (!fixed || !!manifestRootKeys?.has(key(root))) && (!selectedScope || selectedScope.has(key(root)))
        )
        metadata = authorized.items
        if (admissionCurrent && intent.narrowedRefs === null && !authorized.hasExpiringAuthorization)
          checkedLibraryMetadata.set(connection, { vaultId, items: freeze(metadata), admissionCurrent })
      }
      const queryResolution = prepared?.queryResolution ?? (queryIntent ? resolveQueryScope(queryIntent, metadata) : null)
      const domainRoots = queryResolution?.roots ?? metadata.map(({ rootRef }) => rootRef)
      const effectiveReadInput = queryResolution?.narrowed ? { ...readInput, requestedHardScope: domainRoots } : readInput
      if (queryResolution?.narrowed) selectedScope = new Set(domainRoots.map(key))
      const emptyDomain = domainRoots.length === 0
      prepared?.check()
      if (selected)
        durable = createDurableRequestReader(opened, effectiveReadInput, {
          fixedManifest: options.fixedManifest,
          fixedStrategy: options.fixedStrategy,
          skipEmptyScope: true
        })
      const requestId = durable?.context.requestId ?? uuidv7()
      const bindings: RootReadBinding[] =
        durable?.scope.roots.map((member) => ({
          kind: 'durable_manifest' as const,
          rootRef: member.rootRef,
          manifestId: durable!.context.manifestId,
          revisionId: member.revisionId
        })) ?? []
      const selectedRoots = new Map(bindings.map((binding) => [key(binding.rootRef), binding]))
      const snapshots = new Map<string, CapturedNativeText>()
      const unavailable: { rootRef: SourceRef; reasonCode: string }[] = []
      let retainedBytes = 0
      const supplements = [
        ...new Map(
          currentSupplements.map((rawRoot) => {
            const root = SourceRefSchema.parse(rawRoot)
            if (root.vaultId !== vaultId || !['source', 'note'].includes(root.entityType)) throw new Error('CROSS_VAULT_OR_INVALID_ROOT')
            return [key(root), root] as const
          })
        ).values()
      ]
      if (supplements.length > 256) throw new NativeSnapshotLimitError()
      for (const root of supplements) {
        const rootKey = key(root)
        if (selectedScope && !selectedScope.has(rootKey)) continue
        const auth = access.authorize(
          { rootRef: root, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink },
          initialPolicy
        )
        if (auth.decision !== 'allowed') {
          unavailable.push({ rootRef: root, reasonCode: auth.reasonCode })
          continue
        }
        if (selectedRoots.has(rootKey)) continue
        // Choose private-derived native input before attempting any durable read.
        // Its old public index is ineligible; this deliberate supplement is a separate
        // original-input selection, never a fallback after a selected body fails.
        const nativeOnly =
          auth.sourceClass !== 'knowledge' && (root.entityType === 'note' || privateSourceAncestorsOf(root.entityId, connection).length > 0)
        if (!nativeOnly && manifestRootKeys?.has(rootKey)) {
          unavailable.push({ rootRef: root, reasonCode: 'SELECTED_REPRESENTATION_UNAVAILABLE' })
          continue
        }
        if (input.constraints.length) {
          unavailable.push({ rootRef: root, reasonCode: 'TRANSIENT_CONSTRAINT_UNSUPPORTED' })
          continue
        }
        try {
          const snapshot =
            root.entityType === 'source'
              ? captureOpenedSourceText(connection, root.entityId, limit - retainedBytes)
              : captureOpenedNoteText(connection, root.entityId, limit - retainedBytes)
          if (
            access.authorize(
              { rootRef: root, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink },
              initialPolicy
            ).decision !== 'allowed'
          )
            throw new Error('SOURCE_UNAUTHORIZED')
          retainedBytes += snapshot.bytes
          snapshots.set(rootKey, freeze(snapshot))
          const binding: RootReadBinding = {
            kind: 'transient_snapshot',
            rootRef: root,
            requestId,
            snapshotId: uuidv7(),
            textSnapshotHash: snapshot.textSnapshotHash,
            originalHash: snapshot.originalHash,
            nativeStateHash: snapshot.nativeStateHash,
            provenance: snapshot.provenance,
            coverage: snapshot.coverage
          }
          bindings.push(binding)
          selectedRoots.set(rootKey, binding)
          // An owned empty capture is not a completed search domain while OCR
          // or parsing is pending. Keep its real identity, but no eligible body.
          // Already extracted text or human comments remain usable separately.
          if (
            snapshot.kind === 'source' &&
            snapshot.coverage.pending &&
            !snapshot.segments.some((segment) => segment.text.trim()) &&
            !snapshot.annotations.some((annotation) => annotation.body.trim())
          )
            unavailable.push({ rootRef: root, reasonCode: 'RETRIEVAL_NOT_READY' })
        } catch (error) {
          if (!(error instanceof NativeSnapshotLimitError)) throw error
          unavailable.push({ rootRef: root, reasonCode: error.code })
        }
      }
      const unavailableRoots = new Set(unavailable.map((item) => key(item.rootRef)))
      for (const rootRef of domainRoots) {
        const rootKey = key(rootRef)
        if (!selectedRoots.has(rootKey) && !unavailableRoots.has(rootKey)) {
          unavailable.push({ rootRef, reasonCode: selected ? 'SELECTED_REPRESENTATION_UNAVAILABLE' : 'RETRIEVAL_NOT_READY' })
          unavailableRoots.add(rootKey)
        }
      }
      // Capture only user comment bodies for authorized selected roots. Reading
      // annotations neither loads current source text nor repairs a selected
      // durable body. A native root already owns its captured comments.
      const annotationBindings: Extract<RootReadBinding, { kind: 'transient_snapshot' }>[] = [],
        annotationSnapshots = new Map<string, readonly CapturedAnnotationText[]>(),
        annotationUnavailable = new Map<string, string>()
      let annotationUnits = 0
      for (const candidate of connection
        .prepare(
          `SELECT DISTINCT a.target_type,a.target_id FROM annotations a JOIN json_each(?) allowed
          ON a.target_type=json_extract(allowed.value,'$.entityType') AND a.target_id=json_extract(allowed.value,'$.entityId')
          WHERE a.deleted_at IS NULL AND a.body IS NOT NULL AND length(trim(a.body))>0 ORDER BY a.target_type,a.target_id`
        )
        .all(
          JSON.stringify(fixed ? [] : bindings.filter((binding) => binding.kind === 'durable_manifest').map((binding) => binding.rootRef))
        ) as {
        target_type: 'note' | 'source'
        target_id: string
      }[]) {
        const rootRef = { vaultId, entityType: candidate.target_type, entityId: candidate.target_id },
          primary = selectedRoots.get(key(rootRef))
        if (!primary || primary.kind !== 'durable_manifest') continue
        if (input.constraints.length) {
          annotationUnavailable.set(key(rootRef), 'TRANSIENT_CONSTRAINT_UNSUPPORTED')
          continue
        }
        try {
          const annotations = captureOpenedAnnotationText(connection, candidate.target_type, candidate.target_id, limit - retainedBytes),
            serialized = JSON.stringify({ rootRef, annotations }),
            bytes = Buffer.byteLength(serialized)
          if (bytes > limit - retainedBytes || annotationUnits + annotations.length > NATIVE_SNAPSHOT_MAX_UNITS)
            throw new NativeSnapshotLimitError()
          if (
            access.authorize({ rootRef, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink }, initialPolicy)
              .decision !== 'allowed'
          )
            throw new Error('SOURCE_UNAUTHORIZED')
          retainedBytes += bytes
          annotationUnits += annotations.length
          annotationSnapshots.set(key(rootRef), freeze(annotations))
          annotationBindings.push({
            kind: 'transient_snapshot',
            rootRef,
            requestId,
            snapshotId: uuidv7(),
            textSnapshotHash: payloadHash(serialized),
            originalHash: null,
            nativeStateHash: null,
            provenance: 'captured_annotation_state',
            coverage: {
              capturedUnits: annotations.length,
              text: 'annotation_body_complete',
              original: 'unknown',
              precision: 'native_unit',
              pending: false
            }
          })
        } catch (error) {
          if (!(error instanceof NativeSnapshotLimitError)) throw error
          annotationUnavailable.set(key(rootRef), error.code)
        }
      }
      return {
        requestId,
        requestedScope: freeze({
          vaultId,
          hardScope: readInput.requestedHardScope,
          conversationId: input.conversationId,
          projectId: intent.projectId
        }),
        scopeContextHash: requestScopeContextHash(opened, readInput.requestedHardScope, input.conversationId),
        queryResolution,
        effectiveRequestedScope: effectiveReadInput.requestedHardScope,
        lookupCatalog: admissionCurrent ? { items: metadata, current: admissionCurrent } : undefined,
        bindings: freeze(bindings),
        snapshots,
        annotationBindings: freeze(annotationBindings),
        annotationSnapshots,
        annotationUnavailable,
        unavailable: freeze(unavailable),
        retainedBytes,
        selectedScope,
        emptyDomain,
        domainRoots: freeze(domainRoots),
        hasManifest: selected !== null
      }
    }
    const initialized = reuseStableCorpus
      ? withRegisteredKnowledgeAdmission(connection, vaultId, initialize)
      : connection.transaction(initialize)()
    let released = false
    let staleLookup: Error | undefined
    let corpusProof: (CorpusBindingProof & { pinVersion: number }) | null = null
    let rerankingProof: { corpus: CorpusBindingProof; bindings: ReadonlySet<RootReadBinding> } | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let stopClosing = () => {}
    const release = () => {
      if (released) {
        releaseDurable()
        return
      }
      released = true
      corpusProof = null
      rerankingProof = undefined
      initialized.snapshots.clear()
      initialized.annotationSnapshots.clear()
      initialized.retainedBytes = 0
      if (timer) clearInterval(timer)
      timer = undefined
      signal?.removeEventListener('abort', release)
      stopClosing()
      releaseDurable()
    }
    releaseResources = release
    const fail = (error: unknown): never => {
      try {
        release()
      } catch {
        /* Preserve the original denial; outer/final cleanup can retry the same owner pin. */
      }
      throw error
    }
    const assertLifetimeOwner = () => {
      if (released) throw staleLookup ?? new Error('READ_SESSION_RELEASED')
      try {
        signal?.throwIfAborted()
        assertVault()
        if (access.policyStamp().epoch !== initialPolicy.epoch) throw new Error('READ_SESSION_POLICY_CHANGED')
        // A prepared lookup can be readmitted in batches by its caller. A
        // changed snapshot must not fall into a synchronous whole-scope plan.
        prepared?.check()
      } catch (error) {
        // An idle check may retire the pin before the worker reply returns.
        // Preserve the retry reason for the request that owns that reply.
        if (prepared && error instanceof Error && error.message === 'KNOWLEDGE_READ_CHANGED') staleLookup = error
        return fail(error)
      }
    }
    const assertBindingsCurrent = (
      includeExpiration = false,
      inspect?: (binding: RootReadBinding) => void,
      scopes?: Map<string, string>
    ): number => {
      const expiresAt = withRegisteredKnowledgeRead(connection, vaultId, () => {
        if (access.policyStamp().epoch !== initialPolicy.epoch) throw new Error('READ_SESSION_POLICY_CHANGED')
        let earliestExpiration = Infinity
        for (const binding of initialized.bindings) {
          const request = { rootRef: binding.rootRef, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink }
          const scope = binding.kind === 'durable_manifest' ? storedScopeForRead(access, request, initialPolicy, binding.revisionId) : null
          if (scope) {
            // Stored scope authorization has already parsed and validated the lifecycle.
            if (includeExpiration) earliestExpiration = Math.min(earliestExpiration, JSON.parse(scope.lifecycle)[2] ?? Infinity)
            if (scopes && binding.kind === 'durable_manifest') scopes.set(binding.revisionId, payloadScopeKey(scope))
          } else {
            const auth = access.authorize(request, initialPolicy)
            if (auth.decision !== 'allowed') throw new Error(auth.reasonCode)
          }
          inspect?.(binding)
        }
        return earliestExpiration
      })
      assertVault()
      return expiresAt
    }
    const assertLifetime = (inspect?: (binding: RootReadBinding) => void) => {
      assertLifetimeOwner()
      try {
        assertBindingsCurrent(false, inspect)
      } catch (error) {
        return fail(error)
      }
    }
    const assertFullCurrentWithBindings = (inspect?: (binding: RootReadBinding) => void) => {
      assertLifetime(inspect)
      try {
        options.inputGuard?.()
        if (options.fixedManifest) assertEvaluationReadRequest(options.fixedManifest, opened, readInput)
        if (options.fixedStrategy) assertStrategyReadRequest(options.fixedStrategy, opened, readInput)
        durable?.assertCurrent()
      } catch (error) {
        return fail(error)
      }
    }
    const assertFullCurrent = () => assertFullCurrentWithBindings()
    const conversationId = input.conversationId
    const fixedChat = options.fixedManifest && conversationId !== null ? options.fixedManifest : undefined
    // Reuse a committed corpus proof for buffered output. The fixed evaluation
    // still owns its running cell, original files and loaded build.
    const streamStorage =
      (stableCorpus || fixedChat) && conversationId !== null && chatStorage(connection).conversation(conversationId)
        ? chatStorage(connection)
        : null
    const assertStableCorpus = (streaming = false) => {
      if (connection.inTransaction) return assertFullCurrent()
      assertLifetimeOwner()
      try {
        if (streaming && !streamStorage?.conversation(conversationId!)) throw new Error('CONTEXT_UNAUTHORIZED')
        const evaluation = streaming ? fixedChat : undefined
        if (evaluation) assertEvaluationChatStreamLifetime(evaluation)
        else options.inputGuard?.()
        const stamp = readRetrievalDataStamp(connection)
        const pinVersion = representationReaderPinVersion(connection)
        const allowFixture = process.env.JIWEI_TEST_NETWORK === '1'
        if (stamp !== null && corpusProof?.stamp === stamp && corpusProof.allowFixture === allowFixture) {
          if (corpusProof.expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
          if (corpusProof.pinVersion !== pinVersion) {
            durable?.assertPinCurrent()
            if (evaluation && readRetrievalDataStamp(connection) !== stamp) throw new Error('KNOWLEDGE_READ_CHANGED')
            corpusProof.pinVersion = pinVersion
          }
          return
        }
        corpusProof = null
        const lookupMembers = reuseStableCorpus ? durable?.scope.members : undefined,
          previous = lookupMembers ? checkedLookupBindings.get(lookupMembers) : undefined
        if (previous && previous.stamp === stamp && previous.allowFixture === allowFixture) {
          durable?.assertCurrent()
          if (previous.expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
          if (readRetrievalDataStamp(connection) === stamp) {
            corpusProof = { ...previous, pinVersion }
            return
          }
        }
        const scopes = reuseStableCorpus ? new Map<string, string>() : undefined
        if (evaluation) {
          options.inputGuard?.()
          assertEvaluationReadRequest(evaluation, opened, readInput)
        }
        const expiresAt = assertBindingsCurrent(true, undefined, scopes)
        durable?.assertCurrent()
        if (expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
        // Revision availability and some dependency updates do not advance the
        // policy epoch. Only reuse a complete committed check.
        if (stamp !== null && !connection.inTransaction && readRetrievalDataStamp(connection) === stamp) {
          const checked = { stamp, expiresAt, allowFixture, scopes }
          if (lookupMembers) checkedLookupBindings.set(lookupMembers, checked)
          corpusProof = { ...checked, pinVersion }
        } else if (evaluation && stamp !== null) {
          throw new Error('KNOWLEDGE_READ_CHANGED')
        }
      } catch (error) {
        return fail(error)
      }
    }
    const assertCurrent = reuseStableCorpus ? () => assertStableCorpus() : assertFullCurrent
    const assertStreamCurrent = streamStorage ? () => assertStableCorpus(true) : assertCurrent
    // The evaluation's final provenance write can renew this live owner's
    // policy epoch without changing its frozen request or evidence identity.
    const capturedPolicyEpoch = initialPolicy.epoch
    const scopeHash = () =>
      payloadHash(
        JSON.stringify({
          requestedHardScope: initialized.effectiveRequestedScope,
          bindings: initialized.bindings,
          annotationBindings: initialized.annotationBindings,
          policyEpoch: options.fixedManifest ? capturedPolicyEpoch : initialPolicy.epoch
        })
      )
    const originalPlan =
      queryIntent && initialized.queryResolution
        ? bindQueryPlan(queryIntent, initialized.queryResolution, { requestId: initialized.requestId, scopeHash: scopeHash() })
        : null
    if (options.queryFocus && !originalPlan) throw new Error('SUPPLEMENT_QUERY_PLAN_REQUIRED')
    const focused = options.queryFocus && originalPlan ? focusQueryPlan(originalPlan, options.queryFocus) : null,
      queryPlan = focused?.plan ?? originalPlan
    const session: RequestReadSession = {
      connection,
      requestId: initialized.requestId,
      signal,
      traceSink: options.traceSink,
      vaultId,
      conversationId: input.conversationId,
      requestedScope: initialized.requestedScope,
      scopeContextHash: initialized.scopeContextHash,
      get scopeHash() {
        return scopeHash()
      },
      queryPlan,
      queryInput,
      queryFocusFacetIds: focused?.facetIds ?? null,
      bindings: initialized.bindings,
      annotationBindings: initialized.annotationBindings,
      unavailable: initialized.unavailable,
      narrowed: initialized.selectedScope !== null,
      emptyScope: initialized.selectedScope?.size === 0,
      emptyDomain: initialized.emptyDomain,
      domainRoots: initialized.domainRoots,
      durableStatus: initialized.hasManifest ? ('selected' as const) : ('unavailable' as const),
      durable,
      evaluationCloudEmbeddingQuote,
      get released() {
        return released
      },
      get retainedBytes() {
        return initialized.retainedBytes
      },
      assertCurrent,
      readAnnotations(root: SourceRef): RequestAnnotationRead {
        assertCurrent()
        const primary = initialized.bindings.find((candidate) => key(candidate.rootRef) === key(root))
        if (!primary) throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
        const binding =
            primary.kind === 'transient_snapshot'
              ? primary
              : initialized.annotationBindings.find((candidate) => key(candidate.rootRef) === key(root)),
          annotations =
            primary.kind === 'transient_snapshot'
              ? initialized.snapshots.get(key(root))?.annotations
              : initialized.annotationSnapshots.get(key(root)),
          metadata = access.visibleMetadata(root, input.conversationId)
        if (!metadata) return fail(new Error('SOURCE_UNAUTHORIZED'))
        if (!binding || !annotations) throw new Error(initialized.annotationUnavailable.get(key(root)) ?? 'ANNOTATION_VIEW_UNAVAILABLE')
        return { binding, metadata, annotations }
      },
      readRoot(root: SourceRef): RequestRootRead {
        assertCurrent()
        const binding = initialized.bindings.find((candidate) => key(candidate.rootRef) === key(root))
        if (!binding) {
          const unavailable = initialized.unavailable.find((candidate) => key(candidate.rootRef) === key(root))
          if (unavailable) throw new Error(unavailable.reasonCode)
          if (
            (initialized.selectedScope === null || initialized.selectedScope.has(key(root))) &&
            access.authorize(
              { rootRef: root, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink },
              initialPolicy
            ).decision === 'allowed'
          )
            throw new Error(initialized.hasManifest ? 'SELECTED_REPRESENTATION_UNAVAILABLE' : 'RETRIEVAL_NOT_READY')
          throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
        }
        if (binding.kind === 'durable_manifest') {
          try {
            return { kind: binding.kind, binding, ...durable!.readRoot(root) }
          } catch (error) {
            return fail(error)
          }
        }
        const metadata = access.visibleMetadata(root, input.conversationId),
          snapshot = initialized.snapshots.get(key(root))
        if (!metadata || !snapshot) {
          release()
          throw new Error('SOURCE_UNAUTHORIZED')
        }
        return { kind: binding.kind, binding, metadata, snapshot }
      },
      readChunks(root: SourceRef, chunkIds: readonly string[]): RequestChunkRead {
        assertCurrent()
        const binding = initialized.bindings.find((candidate) => key(candidate.rootRef) === key(root))
        if (!binding || binding.kind !== 'durable_manifest') throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
        try {
          const read = { kind: binding.kind, binding, ...durable!.readChunks(root, chunkIds) }
          assertCurrent()
          return read
        } catch (error) {
          return fail(error)
        }
      },
      readChunkGroups(groups: readonly SelectedChunkGroup[]): RequestChunkRead[] {
        assertCurrent()
        if (!groups.length) return []
        const bindings = groups.map(({ root }) => {
          const requested = key(root),
            binding = initialized.bindings.find((candidate) => key(candidate.rootRef) === requested)
          if (!binding || binding.kind !== 'durable_manifest') throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
          return binding
        })
        try {
          const reads = durable!.readChunkGroups(groups)
          assertCurrent()
          return reads.map((read, index) => ({ kind: 'durable_manifest', binding: bindings[index], ...read }))
        } catch (error) {
          return fail(error)
        }
      },
      authorize(root: SourceRef, purpose: AuthorizationContext['purpose'], sink: AuthorizationContext['sink']) {
        assertCurrent()
        if (!initialized.bindings.some((binding) => key(binding.rootRef) === key(root))) throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
        return access.authorize({ rootRef: root, conversationId: input.conversationId, purpose, sink }, initialPolicy)
      },
      authorizeLocalReranking(bindings: readonly RootReadBinding[]): boolean {
        if (!bindings.length) return false
        if (reuseStableCorpus && !connection.inTransaction) assertStableCorpus()
        const proof = reuseStableCorpus && !connection.inTransaction ? corpusProof : null
        const canRerank = (binding: RootReadBinding) =>
          access.authorize(
            { rootRef: binding.rootRef, conversationId: input.conversationId, purpose: 'reranking', sink: { type: 'local' } },
            initialPolicy
          ).decision === 'allowed'
        if (proof) {
          const cached = rerankingProof
          if (cached?.corpus === proof && bindings.every((binding) => cached.bindings.has(binding))) {
            assertLifetimeOwner()
            return true
          }
          if (bindings.some((binding) => !initialized.bindings.includes(binding))) return false
          // The committed lookup already checked the original read scope.
          // Apply the distinct reranking policy only to candidates in that snapshot.
          try {
            const snapshot = openKnowledgeReadSnapshot(connection, vaultId)
            if (!snapshot || snapshot.stamp !== proof.stamp || snapshot.allowFixture !== proof.allowFixture)
              throw new Error('KNOWLEDGE_READ_CHANGED')
            const allowed = snapshot.read(() => {
              if (proof.expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
              durable?.assertPinCurrent()
              return bindings.every(canRerank)
            })
            assertLifetimeOwner()
            if (allowed) rerankingProof = { corpus: proof, bindings: new Set(bindings) }
            return allowed
          } catch (error) {
            return fail(error)
          }
        }
        const pending = new Set(bindings)
        let allowed = true
        assertFullCurrentWithBindings((binding) => {
          if (pending.delete(binding) && !canRerank(binding)) allowed = false
        })
        assertLifetimeOwner()
        return allowed && pending.size === 0
      },
      authorizeQuery(sink: AuthorizationContext['sink']) {
        assertCurrent()
        if (fixed && sink.type !== 'local') {
          const vector = durable?.context.vectorBinding,
            quote = evaluationCloudEmbeddingQuote
          if (
            sink.type !== 'cloud' ||
            !quote ||
            vector?.state !== 'available' ||
            vector.profileId !== quote.profileId ||
            vector.compatibilityEpoch !== quote.compatibilityEpoch ||
            sink.providerId !== quote.providerId ||
            sink.endpointIdentity !== quote.endpointIdentity
          )
            return { allowed: false, reasonCode: 'EVALUATION_RETRIEVAL_BUDGET_UNPROVEN' }
        }
        const gate = access.authorizeQuery(sink, input.conversationId, initialPolicy)
        if (!gate.allowed) return { allowed: false, reasonCode: gate.reasonCode }
        // A selected supplement can affect the query even when its native
        // snapshot was denied. Cloud mode must still check those roots while
        // falling back to an already selected local space.
        const evaluationRoots = sink.type === 'cloud' && fixed && 'questionDependencyRoots' in fixed ? fixed.questionDependencyRoots : []
        const queryRoots =
          getSettings(connection).ai.embedding.mode === 'cloud'
            ? [...initialized.bindings, ...initialized.unavailable, ...evaluationRoots.map((rootRef) => ({ rootRef }))]
            : initialized.bindings
        for (const { rootRef } of queryRoots) {
          const grant = access.authorize({ rootRef, conversationId: input.conversationId, purpose: 'query_embedding', sink }, initialPolicy)
          if (grant.decision !== 'allowed') return { allowed: false, reasonCode: grant.reasonCode }
        }
        return { allowed: true, reasonCode: 'ALLOWED' }
      },
      authorizeWorkGenerationQuery(sink: AuthorizationContext['sink'], lease: JobExecutionLease) {
        assertCurrent()
        const gate = access.authorizeWorkGenerationQuery(sink, input.conversationId, lease, initialPolicy)
        if (!gate.allowed) return { allowed: false, reasonCode: gate.reasonCode }
        for (const root of initialized.domainRoots) {
          const grant = access.authorize(
            { rootRef: root, conversationId: input.conversationId, purpose: 'generation', sink },
            initialPolicy
          )
          if (grant.decision !== 'allowed') return { allowed: false, reasonCode: grant.reasonCode }
        }
        return { allowed: true, reasonCode: 'ALLOWED' }
      },
      authorizeEvaluationGenerationQuery(sink: AuthorizationContext['sink'], lease: EvaluationCellLease) {
        assertCurrent()
        if (lease !== options.fixedManifest) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
        const gate = access.authorizeEvaluationGenerationQuery(sink, input.conversationId, lease, initialPolicy)
        if (!gate.allowed) return { allowed: false, reasonCode: gate.reasonCode }
        for (const root of initialized.domainRoots) {
          const grant = access.authorize(
            { rootRef: root, conversationId: input.conversationId, purpose: 'generation', sink },
            initialPolicy
          )
          if (grant.decision !== 'allowed') return { allowed: false, reasonCode: grant.reasonCode }
        }
        return { allowed: true, reasonCode: 'ALLOWED' }
      },
      release
    }
    // Original user text stays in this request, never in serialized reader/audit metadata.
    Object.defineProperty(session, 'queryPlan', { value: queryPlan, enumerable: false })
    Object.freeze(session)
    if (options.fixedManifest)
      evaluationQueryEmbeddingReservers.set(session, (invocation) =>
        consumeEvaluationQueryEmbedding(options.fixedManifest!, session, invocation)
      )
    if (options.fixedStrategy)
      evaluationQueryEmbeddingReservers.set(session, (invocation) =>
        consumeStrategyQueryEmbedding(options.fixedStrategy!, session, invocation)
      )
    if (options.fixedManifest)
      evaluationEvidenceWriters.set(session, (lease, update) => {
        if (lease !== options.fixedManifest || connection.inTransaction) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
        session.assertCurrent()
        if (durable) commitDurableEvaluationChatEvidence(durable, lease, update)
        else connection.transaction(() => writeEvaluationChatEvidence(lease, update))()
        initialPolicy = access.policyStamp()
        session.assertCurrent()
      })
    noteCreators.set(session, async (creation) => {
      if (fixed) throw new Error('EVALUATION_KNOWLEDGE_WRITES_DISABLED')
      // Load the actual write services only at this concrete write boundary.
      // Pure readers must not initialize note editing/desktop business modules.
      // All awaits finish before the strict owner check and synchronous transaction.
      const [
        { createNote, getNote },
        { replaceDoc },
        { protectNoteAttachments },
        { assertOwnedEvidenceDependencies, deriveEvidenceDependencies },
        { refreshNotePrivacy }
      ] = await Promise.all([
        import('../notes'),
        import('../docs'),
        import('../attachmentDerived'),
        import('./evidenceDependencies'),
        import('../notePrivacy')
      ])
      const effects: (() => void)[] = []
      let installDurable = () => {}
      let committedPolicy = initialPolicy
      const assertConnection = () => {
        assertVault()
        signal?.throwIfAborted()
        if (released || getSqlite() !== connection) throw new Error('NOTE_CREATION_CONNECTION_CHANGED')
      }
      // This proof never captures a current body. Native evidence stays in its
      // original frozen snapshots; only live authority/owner metadata is checked.
      const proof = (createdId?: string) => {
        const policy = access.policyStamp()
        const intent = resolveScopeIntent(opened, input.requestedHardScope, input.conversationId)
        const narrowed = intent.narrowedRefs === null ? null : new Set(intent.narrowedRefs.map(key))
        const roots = access
          .listMetadata(input.conversationId)
          .items.filter(
            ({ rootRef }) => !(rootRef.entityType === 'note' && rootRef.entityId === createdId) && (!narrowed || narrowed.has(key(rootRef)))
          )
        const authorize = (rootRef: SourceRef) => {
          const authorization = access.authorize(
            { rootRef, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink },
            policy
          )
          return { ...authorization, policyEpoch: 0, retention: { ...authorization.retention, policyEpoch: 0 } }
        }
        const query = access.authorizeQuery(input.queryEmbeddingSink ?? input.sink, input.conversationId, policy)
        return payloadHash(
          JSON.stringify({
            intent,
            policy: { ...policy, epoch: 0 },
            roots: roots.map((root) => ({ ...root, authorization: authorize(root.rootRef) })),
            bindings: initialized.bindings.map((binding) => ({ binding, authorization: authorize(binding.rootRef) })),
            query: { ...query, policy: { ...query.policy, epoch: 0 } }
          })
        )
      }
      try {
        const note = connection
          .transaction(() => {
            assertConnection()
            assertCurrent()
            if (creation.evidenceDependencies) assertOwnedEvidenceDependencies(session, creation.evidenceDependencies)
            const before = proof()
            const transition = durable?.prepareNoteCreation()
            const created = createNote({ title: creation.title })
            // This provenance is part of the new-note INSERT transaction, whose
            // existing epoch transition already invalidates every other reader.
            // There is no caller-controlled epoch waiver or generic write hook.
            const graph = deriveEvidenceDependencies(
                created.id,
                creation.evidenceDependencies ?? {
                  artifactRef: uuidv7(),
                  dependencies: [],
                  completeness: 'legacy_unknown'
                }
              ),
              update = addEvidenceDependencyGraphs(readNoteState(created.id), [graph])
            if (update)
              connection
                .prepare('INSERT INTO note_updates(note_id,[update],created_at) VALUES(?,?,?)')
                .run(created.id, Buffer.from(update), Date.now())
            if (creation.sourceIds.length) protectNoteAttachments(created.id, creation.sourceIds, (effect) => effects.push(effect))
            refreshNotePrivacy([created.id], (effect) => effects.push(effect))
            replaceDoc(created.id, creation.doc, undefined, (effect) => effects.push(effect))
            assertConnection()
            const current = getNote(created.id)
            if (!current || current.deletedAt !== null) throw new Error('NOTE_CREATION_OUTPUT_UNAVAILABLE')
            committedPolicy = access.policyStamp()
            // Only this known INSERT and its new-note privacy exclusion may advance
            // the counter; unrelated changes, including reversible toggles, fail.
            const persisted = connection.prepare('SELECT ai_excluded FROM notes WHERE id=?').get(created.id) as { ai_excluded: number }
            if (committedPolicy.epoch !== initialPolicy.epoch + 1 + persisted.ai_excluded) throw new Error('NOTE_CREATION_EPOCH_MISMATCH')
            if (proof(created.id) !== before) throw new Error('NOTE_CREATION_SCOPE_CHANGED')
            if (transition) installDurable = transition.revalidate()
            return current
          })
          .immediate()
        installDurable()
        initialPolicy = committedPolicy
        assertCurrent()
        for (const effect of effects) effect()
        return note
      } catch (error) {
        return fail(error)
      }
    })
    proposalCreators.set(session, async (creation) => {
      if (fixed) throw new Error('EVALUATION_KNOWLEDGE_WRITES_DISABLED')
      const [
        { createProposal },
        { protectProposalEvidence },
        { assertOwnedEvidenceDependencies, deriveEvidenceDependencies, noteEvidenceDependencyGraphs, dependencyEvidenceRoot },
        { canUseNote, privateAttachmentsOf },
        { stateToContent }
      ] = await Promise.all([
        import('../proposals'),
        import('../attachmentDerived'),
        import('./evidenceDependencies'),
        import('../notePrivacy'),
        import('../docs')
      ])
      const noteId = creation.input.noteId,
        effects: (() => void)[] = [],
        assertConnection = () => {
          assertVault()
          signal?.throwIfAborted()
          if (released || getSqlite() !== connection) throw new Error('PROPOSAL_CONNECTION_CHANGED')
        },
        target = () =>
          connection.prepare('SELECT * FROM notes WHERE id=? AND deleted_at IS NULL').get(noteId) as Record<string, unknown> | undefined,
        targetIdentity = (row: Record<string, unknown>) => JSON.stringify({ ...row, ai_excluded: 0 }),
        documentHash = () => payloadHash(JSON.stringify(stateToContent(readNoteState(noteId)))),
        // Only this destination's new provenance may change. Original evidence
        // remains in the same selected/native snapshots; no body is recaptured.
        authorityProof = () => {
          const policy = access.policyStamp(),
            intent = resolveScopeIntent(opened, input.requestedHardScope, input.conversationId),
            narrowed = intent.narrowedRefs === null ? null : new Set(intent.narrowedRefs.map(key)),
            isTarget = (root: SourceRef) => root.entityType === 'note' && root.entityId === noteId,
            authorize = (rootRef: SourceRef) => {
              const auth = access.authorize(
                { rootRef, conversationId: input.conversationId, purpose: input.purpose, sink: input.sink },
                policy
              )
              return { ...auth, policyEpoch: 0, retention: { ...auth.retention, policyEpoch: 0 } }
            }
          return {
            intent,
            policy: { ...policy, epoch: 0 },
            roots: access
              .listMetadata(input.conversationId)
              .items.filter(({ rootRef }) => !isTarget(rootRef) && (!narrowed || narrowed.has(key(rootRef))))
              .map((root) => ({ ...root, authorization: authorize(root.rootRef) })),
            bindings: initialized.bindings
              .filter((binding) => !isTarget(binding.rootRef))
              .map((binding) => ({ binding, authorization: authorize(binding.rootRef) }))
          }
        },
        dependsOnTarget = (root: SourceRef): boolean => {
          if (root.entityType !== 'note') return false
          const pending = [root.entityId],
            visited = new Set<string>()
          while (pending.length) {
            const id = pending.pop()!
            if (id === noteId) return true
            if (visited.has(id)) continue
            if (visited.size >= 10000) throw new Error('EVIDENCE_DEPENDENCY_RESOURCE_LIMIT')
            visited.add(id)
            for (const graph of noteEvidenceDependencyGraphs(connection, id))
              for (const dependency of graph.dependencies) {
                const parent = dependencyEvidenceRoot(dependency)
                if (parent?.entityType === 'note' && parent.vaultId === vaultId) pending.push(parent.entityId)
              }
          }
          return false
        },
        authorityHash = (proof: ReturnType<typeof authorityProof>, omitDependentNotes: boolean) =>
          payloadHash(
            JSON.stringify({
              ...proof,
              roots: proof.roots.filter(({ rootRef }) => !omitDependentNotes || !dependsOnTarget(rootRef)),
              bindings: proof.bindings.filter(({ binding }) => !omitDependentNotes || !dependsOnTarget(binding.rootRef))
            })
          ),
        queryProof = () => {
          const query = access.authorizeQuery(input.queryEmbeddingSink ?? input.sink, input.conversationId)
          return JSON.stringify({ ...query, policy: { ...query.policy, epoch: 0 } })
        }
      let installDurable = () => {},
        committedPolicy = initialPolicy,
        tightened = false
      try {
        const proposal = connection
          .transaction(() => {
            assertConnection()
            assertCurrent()
            assertOwnedEvidenceDependencies(session, creation.evidenceDependencies)
            const before = target()
            if (!before || !canUseNote(noteId, input.conversationId, connection)) throw new Error('PROPOSAL_TARGET_UNAVAILABLE')
            const content = documentHash(),
              existing = noteEvidenceDependencyGraphs(connection, noteId).map((graph) => JSON.stringify(graph)),
              authority = authorityProof(),
              query = queryProof(),
              transition = durable?.prepareNoteCreation(),
              proposal = createProposal({ ...creation.input, conversationId: input.conversationId ?? undefined }, (effect) =>
                effects.push(effect)
              ),
              graph = deriveEvidenceDependencies(proposal.id, creation.evidenceDependencies)
            protectProposalEvidence(proposal.id, graph, (effect) => effects.push(effect))
            assertConnection()
            const after = target(),
              retained = noteEvidenceDependencyGraphs(connection, noteId).map((item) => JSON.stringify(item)),
              persisted = connection.prepare('SELECT ops FROM proposals WHERE id=? AND note_id=?').get(proposal.id, noteId) as
                { ops: string } | undefined
            if (
              !after ||
              targetIdentity(after) !== targetIdentity(before) ||
              documentHash() !== content ||
              existing.some((item) => !retained.includes(item)) ||
              !retained.includes(JSON.stringify(graph)) ||
              !persisted ||
              JSON.stringify(JSON.parse(persisted.ops).evidenceDependencies) !== JSON.stringify(graph)
            )
              throw new Error('PROPOSAL_OUTPUT_CHANGED')
            committedPolicy = access.policyStamp()
            if (committedPolicy.epoch !== initialPolicy.epoch + 1 + Number(after.ai_excluded) - Number(before.ai_excluded))
              throw new Error('PROPOSAL_EPOCH_MISMATCH')
            tightened =
              creation.evidenceDependencies.completeness !== 'complete' ||
              privateAttachmentsOf(noteId, connection).length > 0 ||
              !canUseNote(noteId, input.conversationId, connection)
            if (authorityHash(authorityProof(), tightened) !== authorityHash(authority, tightened))
              throw new Error('PROPOSAL_INPUTS_CHANGED')
            if (!tightened) {
              if (queryProof() !== query) throw new Error('PROPOSAL_INPUTS_CHANGED')
              if (transition) installDurable = transition.revalidate()
            }
            return proposal
          })
          .immediate()
        if (tightened) release()
        else {
          installDurable()
          initialPolicy = committedPolicy
          assertCurrent()
        }
        for (const effect of effects) effect()
        return proposal
      } catch (error) {
        return fail(error)
      }
    })
    owned.add(session)
    originChecks.set(session, assertVault)
    streamChecks.set(session, assertStreamCurrent)
    if (reuseStableCorpus)
      lookupLexicalSnapshots.set(session, () => {
        const proof = corpusProof
        if (
          !connection.inTransaction ||
          !proof?.scopes ||
          proof.stamp !== readRetrievalDataStamp(connection) ||
          proof.allowFixture !== (process.env.JIWEI_TEST_NETWORK === '1')
        )
          return null
        if (proof.expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
        if (proof.pinVersion !== representationReaderPinVersion(connection)) durable?.assertPinCurrent()
        const catalog = initialized.lookupCatalog
        if (!catalog?.current()) return { scopes: proof.scopes }
        let titles = normalizedLookupTitles.get(catalog.items)
        if (!titles) {
          titles = new Map(catalog.items.map(({ rootRef, title }) => [titleKey(rootRef), normalizeLexical(title)]))
          normalizedLookupTitles.set(catalog.items, titles)
        }
        return {
          scopes: proof.scopes,
          normalizedTitle: (root) => (root.vaultId === vaultId ? titles.get(titleKey(root)) : undefined)
        }
      })
    signal?.addEventListener('abort', release, { once: true })
    stopClosing = observeKnowledgeLifetime(connection, assertCurrent, release)
    // Recheck live ownership during idle awaits; evidence remains the captured snapshot.
    const assertIdle = reuseStableCorpus || streamStorage ? assertStreamCurrent : assertLifetime
    timer = setInterval(() => {
      try {
        assertIdle()
      } catch {
        release()
      }
    }, 250)
    timer.unref()
    prepared?.check()
    assertStreamCurrent()
    return session
  } catch (error) {
    try {
      releaseResources()
    } catch {
      /* Keep the original initialization failure. */
    }
    try {
      releaseDurable()
    } catch {
      /* Never mask the original owner failure with cleanup. */
    }
    throw error
  }
}
