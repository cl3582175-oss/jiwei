import { assertJobExecution, type JobExecutionLease } from '../jobs'
import { canProcessLocalSource } from '../attachmentsAccess'
import { freeze } from '../ai/representationEncoding'
import type Database from 'better-sqlite3'
import { payloadHash, payloadScopeKey, type RootPayloadScope } from '../../db/derivedPayloads'
import { createKnowledgeAccess, endpointIdentity, authorizedPayloadScope, type AccessRequest } from './access'
import { captureOriginal, StaleInputError, type OriginalProof } from './sourceInput'
import { readRecipeSelection, readStoredRecipe, type DocumentProjectionSelector } from './processingRecipe'
import { createScopePlanner, type ScopePlanRequest } from '../ai/scopePlan'
import { assertEmbeddingSpace, type EmbeddingProjectionTarget } from '../ai/embeddingProfile'
import { EmbeddingProfileSchema, DomainIdSchema, Sha256Schema, type EmbeddingProfile, type SourceRef } from '@shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { strategyBaseSelector, type StrategyRecipeSelector } from './strategySlots'
import {
  captureNativeObservations,
  captureNativeObservationIntent,
  isNativeObservationSelector,
  nativeObservationBaseSelector,
  nativeObservationRevisionCurrent,
  readRevisionNativeObservation,
  type NativeObservationProof,
  type NativeObservationSelector
} from './nativeObservationInput'

/** Chosen by the registered main-process definition, never by a payload permission flag. */
export type JobInput =
  | { kind: 'local-preview'; root: SourceRef; recipe: { parseVersion: number; worker: string } }
  | { kind: 'retained-revision'; root: SourceRef; revisionId: string; projectionTarget?: EmbeddingProjectionTarget }
  | {
      kind: 'parser'
      root: SourceRef
      /** The ordinary ingest owner can publish structural coverage before the optional model job. */
      lexicalOnly?: true
      recipeSelector:
        | 'document-v1'
        | 'code-v1'
        | DocumentProjectionSelector
        | 'text-projection-v1'
        | 'code-projection-v1'
        | 'table-projection-v1'
        | NativeObservationSelector
        | StrategyRecipeSelector
    }
  | { kind: 'derived'; root: SourceRef; recipeSelector: string; access: Omit<AccessRequest, 'rootRef'>; scope: ScopePlanRequest }
function processingAccess(input: JobInput): Omit<AccessRequest, 'rootRef'> {
  if (input.kind === 'parser' || input.kind === 'retained-revision') return { purpose: 'semantic_judgment', sink: { type: 'local' } }
  if (input.kind === 'derived') return input.access
  throw new StaleInputError('SOURCE_UNAUTHORIZED')
}
export interface JobInputProof {
  version: 1
  original: OriginalProof
  policyEpoch: number
  configurationHash: string
  recipe: unknown
  parserHash: string | null
  embedding: { id: string; epoch: string; hash: string } | null
  lexicalOnly?: true
  scopeHash: string | null
  persistenceScope: RootPayloadScope | null
  /** Completed input retention only; never a fresh parser/write grant. */
  retainedRevisionId?: string
  observation?: NativeObservationProof
  speech?: { hash: string; runtimeHash: string }
}
const guards = new WeakMap<object, JobInput['kind']>()
type RetainedRevision = { id: string; lexicalForProfile?: string | null }
const retainedRevisions = new WeakMap<JobInputGuard, RetainedRevision>()
const parserSelectors = new WeakMap<JobInputGuard, Extract<JobInput, { kind: 'parser' }>['recipeSelector']>()
const observations = new WeakMap<JobInputGuard, ReturnType<typeof captureNativeObservations>>()
const speechResources = new WeakMap<JobInputGuard, Awaited<ReturnType<typeof import('../asr').captureInstalledAsr>>>()
const issuer = Symbol('job-input-owner')
export const jobConfigurationHash = (db: Database.Database): string =>
  payloadHash(JSON.stringify(db.prepare("SELECT key,value FROM settings WHERE key IN ('ai','retrieval') ORDER BY key").all()))
/** Parser input identity only; this hash never grants source or execution access. */
export const parserJobScopeHash = (root: SourceRef): string =>
  payloadHash(JSON.stringify({ kind: 'parser', root, purpose: 'semantic_judgment' }))
function assertSelectedEmbedding(db: Database.Database, profile: EmbeddingProfile): void {
  const row = db.prepare("SELECT value FROM settings WHERE key='ai'").get() as { value: string } | undefined
  const selected = row ? JSON.parse(row.value).embedding : null
  const mode = selected?.mode ?? 'local'
  if (profile.model.mode === 'local') {
    if (mode !== 'local') throw new StaleInputError()
  } else {
    const provider = db
      .prepare('SELECT base_url FROM providers WHERE id=? AND enabled=1 AND deleted_at IS NULL')
      .get(selected?.providerId ?? '') as { base_url: string } | undefined
    if (
      mode !== 'cloud' ||
      selected.model !== profile.model.requested ||
      selected.providerId !== profile.model.credentialRef ||
      !provider ||
      endpointIdentity(provider.base_url) !== profile.model.endpointIdentity
    )
      throw new StaleInputError()
  }
}

function readJobEmbedding(db: Database.Database, profileId: string) {
  const row = db
    .prepare(
      `SELECT p.profile,p.profile_hash,e.id FROM embedding_profiles p JOIN embedding_compatibility_epochs e ON e.profile_id=p.id WHERE p.id=? ORDER BY e.epoch DESC LIMIT 1`
    )
    .get(profileId) as { profile: string; profile_hash: string; id: string } | undefined
  if (!row) throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  const profile = EmbeddingProfileSchema.parse(JSON.parse(row.profile))
  assertSelectedEmbedding(db, profile)
  assertEmbeddingSpace(db, { profile, epochId: row.id })
  return { profile, binding: { id: profileId, epoch: row.id, hash: row.profile_hash } }
}

export function embeddingAccess(rootRef: SourceRef, profile: EmbeddingProfile, conversationId?: string | null): AccessRequest {
  const model = profile.model
  return {
    rootRef,
    conversationId,
    purpose: model.mode === 'local' ? 'local_embedding' : 'cloud_embedding',
    sink:
      model.mode === 'local'
        ? { type: 'local' }
        : { type: 'cloud', providerId: model.credentialRef, endpointIdentity: model.endpointIdentity }
  }
}

function retainedProjectionBinding(
  db: Database.Database,
  access: ReturnType<typeof createKnowledgeAccess>,
  root: SourceRef,
  target: EmbeddingProjectionTarget
): JobInputProof['embedding'] {
  const { profile, binding } = readJobEmbedding(db, target.profileId)
  if (binding.epoch !== target.epochId || binding.hash !== target.profileHash) throw new StaleInputError()
  return access.authorize(embeddingAccess(root, profile)).decision === 'allowed' ? binding : null
}

/** Retained enqueue/resume preflight reads only stored metadata. It issues no
 * capability and never hashes/decodes original bodies or loads an ASR runtime. */
function retainedIntent(opened: OpenedRepresentationVault, input: Extract<JobInput, { kind: 'retained-revision' }>, sourceEpoch: number) {
  const db = opened.connection,
    root = input.root,
    access = createKnowledgeAccess(db, opened.vaultId)
  DomainIdSchema.parse(input.revisionId)
  const row = db
    .prepare(
      'SELECT root_type,root_id,recipe_id,source_epoch,original_content_hash,parser_profile_id,payload_scope_key,availability FROM representation_revisions WHERE id=?'
    )
    .get(input.revisionId) as
    | {
        root_type: string
        root_id: string
        recipe_id: string
        source_epoch: number
        original_content_hash: string | null
        parser_profile_id: string | null
        payload_scope_key: string | null
        availability: string
      }
    | undefined
  if (
    !row ||
    row.root_type !== root.entityType ||
    row.root_id !== root.entityId ||
    row.source_epoch !== sourceEpoch ||
    row.availability !== 'available' ||
    !Sha256Schema.safeParse(row.original_content_hash).success
  )
    throw new StaleInputError()
  const scope = authorizedPayloadScope(access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } })),
    recipe = { ...readStoredRecipe(db, row.recipe_id), selectionKind: 'retained_revision' as const }
  if (
    !scope ||
    row.payload_scope_key !== payloadScopeKey(scope) ||
    !recipe.config.parserProfileId ||
    row.parser_profile_id !== recipe.config.parserProfileId
  )
    throw new StaleInputError()
  const parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(recipe.config.parserProfileId) as { engine: string } | undefined
  if (!parser) throw new StaleInputError()
  // A lexical-only retained revision has no vector model to authorize.
  const { profile, binding } =
    !input.projectionTarget && recipe.config.embeddingProfileId
      ? readJobEmbedding(db, recipe.config.embeddingProfileId)
      : { profile: null, binding: null }
  if (profile && access.authorize(embeddingAccess(root, profile)).decision !== 'allowed') throw new StaleInputError('SOURCE_UNAUTHORIZED')
  const observation = readRevisionNativeObservation(opened, root, input.revisionId)
  if (parser.engine === 'jiwei-native-pipeline') {
    const epoch = (type: string, id: string) =>
      (
        db.prepare('SELECT epoch FROM source_observation_epochs WHERE root_type=? AND root_id=?').get(type, id) as
          { epoch: number } | undefined
      )?.epoch ?? 0
    if (
      !observation ||
      epoch(root.entityType, root.entityId) !== observation.rootEpoch ||
      observation.assets.some((asset) => epoch('asset', asset.id) !== asset.epoch)
    )
      throw new StaleInputError()
  }
  return JSON.stringify({
    version: 1,
    inputHash: payloadHash(JSON.stringify(input)),
    sourceEpoch,
    configurationHash: jobConfigurationHash(db),
    policyEpoch: access.policyStamp().epoch,
    retainedRevisionId: input.revisionId,
    originalHash: row.original_content_hash,
    scopeKey: row.payload_scope_key,
    recipe,
    parserHash: payloadHash(JSON.stringify(parser)),
    embedding: input.projectionTarget ? retainedProjectionBinding(db, access, root, input.projectionTarget) : binding,
    observation
  })
}
/** Durable enqueue intent: metadata only, never body bytes or a cached grant.
 * Full original hashing remains the execution guard's responsibility. */
export function captureJobIntent(opened: OpenedRepresentationVault, input: JobInput): string {
  const db = opened.connection
  const access = createKnowledgeAccess(db, opened.vaultId)
  const root = input.root
  if (root.vaultId !== opened.vaultId) throw new StaleInputError()
  const epoch = db.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(root.entityType, root.entityId) as
    { epoch: number } | undefined
  if (!epoch) throw new StaleInputError('SOURCE_UNAVAILABLE')
  if (input.kind === 'local-preview') {
    if (root.entityType !== 'source' || !canProcessLocalSource(root.entityId, db)) throw new StaleInputError('SOURCE_UNAUTHORIZED')
  } else {
    const intentAccess = processingAccess(input)
    for (const request of [
      { ...intentAccess, rootRef: root },
      { rootRef: root, conversationId: intentAccess.conversationId, purpose: 'persistence' as const, sink: { type: 'local' as const } }
    ])
      if (access.authorize(request).decision !== 'allowed') throw new StaleInputError('SOURCE_UNAUTHORIZED')
  }
  if (input.kind === 'retained-revision') return retainedIntent(opened, input, epoch.epoch)
  // Input itself is owner-selected. Hash rather than persist scope/query metadata.
  return JSON.stringify({
    version: 1,
    inputHash: payloadHash(JSON.stringify(input)),
    sourceEpoch: epoch.epoch,
    scopeHash: input.kind === 'derived' ? createScopePlanner(opened).plan(input.scope).effectiveScope.scopeHash : null,
    configurationHash: jobConfigurationHash(db),
    recipe: input.kind !== 'local-preview' ? readRecipeSelection(db, input.recipeSelector) : input.recipe,
    ...(input.kind === 'parser' && isNativeObservationSelector(input.recipeSelector)
      ? { observation: captureNativeObservationIntent(opened, root) }
      : {})
  })
}
export class JobInputGuard {
  private constructor(
    token: symbol,
    kind: JobInput['kind'],
    readonly connection: Database.Database,
    readonly proof: JobInputProof,
    private readonly check: () => void,
    readonly executionLease?: JobExecutionLease
  ) {
    if (token !== issuer) throw new StaleInputError()
    guards.set(this, kind)
    Object.freeze(this)
  }
  dispose(): void {
    guards.delete(this)
    retainedRevisions.delete(this)
    parserSelectors.delete(this)
    observations.delete(this)
    speechResources.delete(this)
  }
  assertCurrent(): void {
    if (!guards.has(this)) throw new StaleInputError()
    if (this.executionLease) assertJobExecution(this.executionLease, this.connection, this.proof.original.root.vaultId)
    this.check()
  }
  /** No arbitrary validator port: only this owner can issue live guards. */
  static async capture(
    opened: OpenedRepresentationVault,
    input: JobInput,
    signal?: AbortSignal,
    executionLease?: JobExecutionLease
  ): Promise<JobInputGuard> {
    if (input.kind === 'retained-revision') {
      if (!executionLease) throw new StaleInputError()
      assertJobExecution(executionLease, opened.connection, opened.vaultId)
      input = freeze(structuredClone(input))
      captureJobIntent(opened, input)
      return JobInputGuard.captureRetained(opened, input.revisionId, signal, executionLease, { projectionTarget: input.projectionTarget })
    }
    return JobInputGuard.issue(opened, input, signal, executionLease)
  }
  /** Independently authorize an unchanged completed revision for this live
   * builder. A newer default parser recipe does not erase the old valid index;
   * this capability cannot parse or write another representation revision. */
  static async captureRetained(
    opened: OpenedRepresentationVault,
    revisionId: string,
    signal: AbortSignal | undefined,
    executionLease: JobExecutionLease,
    options: { manifestProfileId?: string | null; projectionTarget?: EmbeddingProjectionTarget } = {}
  ): Promise<JobInputGuard> {
    assertJobExecution(executionLease, opened.connection, opened.vaultId)
    const row = opened.connection
      .prepare('SELECT root_type,root_id,availability FROM representation_revisions WHERE id=?')
      .get(revisionId) as { root_type: 'source' | 'note'; root_id: string; availability: string } | undefined
    if (!row || row.availability !== 'available') throw new StaleInputError()
    return JobInputGuard.issue(
      opened,
      {
        kind: 'parser',
        root: { vaultId: opened.vaultId, entityType: row.root_type, entityId: row.root_id },
        recipeSelector: 'document-projection-v1'
      },
      signal,
      executionLease,
      { id: revisionId, ...options }
    )
  }
  private static async issue(
    opened: OpenedRepresentationVault,
    input: Exclude<JobInput, { kind: 'retained-revision' }>,
    signal?: AbortSignal,
    executionLease?: JobExecutionLease,
    retainedInput?: { id: string; manifestProfileId?: string | null; projectionTarget?: EmbeddingProjectionTarget }
  ): Promise<JobInputGuard> {
    input = freeze(structuredClone(input))
    const { connection: db } = opened
    const retainedRevisionId = retainedInput?.id
    if (executionLease) assertJobExecution(executionLease, db, opened.vaultId)
    const retained = retainedRevisionId
      ? (db.prepare('SELECT recipe_id FROM representation_revisions WHERE id=?').get(retainedRevisionId) as
          { recipe_id: string } | undefined)
      : undefined
    if (retainedRevisionId && !retained) throw new StaleInputError()
    const retainedObservation = retainedRevisionId ? readRevisionNativeObservation(opened, input.root, retainedRevisionId) : null
    const selectedRecipe = () =>
      retained
        ? { ...readStoredRecipe(db, retained.recipe_id), selectionKind: 'retained_revision' as const }
        : input.kind !== 'local-preview'
          ? readRecipeSelection(db, input.recipeSelector)
          : null
    const access = createKnowledgeAccess(db, opened.vaultId),
      policy = access.policyStamp()
    const config = jobConfigurationHash(db)
    const requestAccess = input.kind === 'local-preview' ? null : processingAccess(input)
    if (input.kind === 'local-preview') {
      if (input.root.entityType !== 'source' || !canProcessLocalSource(input.root.entityId, db))
        throw new StaleInputError('SOURCE_UNAUTHORIZED')
    } else {
      if (
        input.kind === 'derived' &&
        (input.scope.purpose !== input.access.purpose ||
          JSON.stringify(input.scope.sink) !== JSON.stringify(input.access.sink) ||
          input.scope.conversationId !== (requestAccess!.conversationId ?? null))
      )
        throw new StaleInputError('SCOPE_INTENTION_MISMATCH')
      if (
        access.authorize({ ...requestAccess!, rootRef: input.root }, policy).decision !== 'allowed' ||
        access.authorize(
          { rootRef: input.root, purpose: 'persistence', sink: { type: 'local' }, conversationId: requestAccess!.conversationId },
          policy
        ).decision !== 'allowed'
      )
        throw new StaleInputError('SOURCE_UNAUTHORIZED')
    }
    const original = await captureOriginal(opened, input.root, signal)
    const observation =
      !retainedRevisionId && input.kind === 'parser' && isNativeObservationSelector(input.recipeSelector)
        ? captureNativeObservations(opened, original.proof, input.recipeSelector)
        : null
    const planner = input.kind === 'derived' ? createScopePlanner(opened) : null
    const plan = input.kind === 'derived' ? planner!.plan(input.scope) : null
    const recipe = input.kind !== 'local-preview' ? selectedRecipe()! : input.recipe
    const lexicalOnly = input.kind === 'parser' && input.lexicalOnly === true
    let parserHash: string | null = null,
      embedding: JobInputProof['embedding'] = null,
      lexicalForProfile: string | null | undefined
    if (input.kind !== 'local-preview') {
      const selection = selectedRecipe()!
      if (!selection.config.parserProfileId) throw new Error('PARSER_PROFILE_UNCONFIGURED')
      const parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(selection.config.parserProfileId)
      if (!parser) throw new Error('PARSER_PROFILE_UNCONFIGURED')
      parserHash = payloadHash(JSON.stringify(parser))
      if (retainedInput?.projectionTarget) {
        embedding = retainedProjectionBinding(db, access, input.root, retainedInput.projectionTarget)
        if (!embedding) lexicalForProfile = retainedInput.projectionTarget.profileId
      } else {
        const targetProfile = retainedInput?.manifestProfileId
        if (targetProfile !== undefined && targetProfile !== selection.config.embeddingProfileId) lexicalForProfile = targetProfile
        if (selection.config.embeddingProfileId && lexicalForProfile === undefined && !lexicalOnly)
          embedding = readJobEmbedding(db, selection.config.embeddingProfileId).binding
      }
    }
    const speech =
      !retainedRevisionId && input.kind === 'parser' && nativeObservationBaseSelector(input.recipeSelector) === 'media-v1'
        ? await (await import('../asr')).captureInstalledAsr(signal)
        : null
    const persistenceScope =
      input.kind !== 'local-preview'
        ? authorizedPayloadScope(
            access.authorize(
              { rootRef: input.root, purpose: 'persistence', sink: { type: 'local' }, conversationId: requestAccess!.conversationId },
              policy
            )
          )
        : null
    const proof: JobInputProof = {
      version: 1,
      original: original.proof,
      policyEpoch: policy.epoch,
      configurationHash: config,
      recipe,
      parserHash,
      embedding,
      ...(lexicalOnly ? { lexicalOnly: true as const } : {}),
      scopeHash: input.kind === 'parser' ? parserJobScopeHash(input.root) : (plan?.effectiveScope.scopeHash ?? null),
      persistenceScope,
      ...(retainedRevisionId ? { retainedRevisionId } : {}),
      ...(observation || retainedObservation ? { observation: structuredClone(observation?.proof ?? retainedObservation!) } : {}),
      ...(speech ? { speech: { hash: speech.proof.hash, runtimeHash: speech.proof.runtimeHash } } : {})
    }
    const check = (): void => {
      signal?.throwIfAborted()
      original.assertCurrent()
      observation?.assertCurrent()
      speech?.assertCurrentSync()
      if (access.policyStamp().epoch !== policy.epoch || jobConfigurationHash(db) !== config) throw new StaleInputError()
      if (input.kind === 'local-preview' && (input.root.entityType !== 'source' || !canProcessLocalSource(input.root.entityId, db)))
        throw new StaleInputError('SOURCE_UNAUTHORIZED')
      if (input.kind !== 'local-preview') {
        const auth = access.authorize({ ...requestAccess!, rootRef: input.root }, policy)
        const persistence = access.authorize(
          { rootRef: input.root, purpose: 'persistence', sink: { type: 'local' }, conversationId: requestAccess!.conversationId },
          policy
        )
        if (
          auth.decision !== 'allowed' ||
          persistence.decision !== 'allowed' ||
          persistence.retention.bodyStorage !== 'persistent' ||
          !persistenceScope ||
          JSON.stringify(authorizedPayloadScope(persistence)) !== JSON.stringify(persistenceScope)
        )
          throw new StaleInputError('SOURCE_UNAUTHORIZED')
        if (
          input.kind === 'derived' &&
          (plan!.status !== 'ready' ||
            !plan!.roots.some((r) => r.rootRef.entityId === input.root.entityId && r.rootRef.entityType === input.root.entityType))
        )
          throw new StaleInputError('SCOPE_UNAVAILABLE')
        if (input.kind === 'derived') planner!.assertCurrent(plan!)
        if (retainedRevisionId) {
          const row = db
            .prepare(
              `SELECT root_type,root_id,source_epoch,original_content_hash,recipe_id,payload_scope_key,availability
            FROM representation_revisions WHERE id=?`
            )
            .get(retainedRevisionId) as
            | {
                root_type: string
                root_id: string
                source_epoch: number
                original_content_hash: string
                recipe_id: string
                payload_scope_key: string | null
                availability: string
              }
            | undefined
          if (
            !row ||
            row.availability !== 'available' ||
            row.root_type !== input.root.entityType ||
            row.root_id !== input.root.entityId ||
            row.source_epoch !== original.proof.sourceEpoch ||
            row.original_content_hash !== original.proof.snapshotHash ||
            row.recipe_id !== retained!.recipe_id ||
            row.payload_scope_key !== payloadScopeKey(persistenceScope)
          )
            throw new StaleInputError()
          if (!nativeObservationRevisionCurrent(opened, input.root, retainedRevisionId)) throw new StaleInputError()
        }
        const selected = selectedRecipe()!
        if (JSON.stringify(selected) !== JSON.stringify(recipe)) throw new StaleInputError()
        const parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(selected.config.parserProfileId)
        if (payloadHash(JSON.stringify(parser)) !== parserHash) throw new StaleInputError()
        if (embedding) {
          const latest = db
            .prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
            .get(embedding.id) as { id: string } | undefined
          const row = db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(embedding.id) as
            { profile: string; profile_hash: string } | undefined
          if (!row || row.profile_hash !== embedding.hash || latest?.id !== embedding.epoch) throw new StaleInputError()
          try {
            const profile = EmbeddingProfileSchema.parse(JSON.parse(row.profile))
            const embeddingAuth = access.authorize(embeddingAccess(input.root, profile, requestAccess!.conversationId), policy)
            if (embeddingAuth.decision !== 'allowed') throw new StaleInputError('SOURCE_UNAUTHORIZED')
            assertSelectedEmbedding(db, profile)
            assertEmbeddingSpace(db, { profile: EmbeddingProfileSchema.parse(JSON.parse(row.profile)), epochId: embedding.epoch })
          } catch {
            throw new StaleInputError()
          }
        }
      }
    }
    const guard = new JobInputGuard(issuer, input.kind, db, freeze(proof), check, executionLease)
    if (retainedInput) retainedRevisions.set(guard, { id: retainedInput.id, lexicalForProfile })
    else if (input.kind === 'parser') parserSelectors.set(guard, input.recipeSelector)
    if (observation) observations.set(guard, observation)
    if (speech) speechResources.set(guard, speech)
    guard.assertCurrent()
    return guard
  }
}
export function assertOwnedJobInput(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease
): void {
  assertJobExecution(executionLease, connection, vaultId)
  if (
    !guards.has(guard) ||
    guard.connection !== connection ||
    guard.proof.original.root.vaultId !== vaultId ||
    guard.executionLease !== executionLease
  )
    throw new StaleInputError()
  guard.assertCurrent()
}

export function assertWritableJobInput(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease
): void {
  assertOwnedJobInput(guard, connection, vaultId, executionLease)
  if (retainedRevisions.has(guard)) throw new Error('RETAINED_REVISION_READ_ONLY')
}
export function assertRetainedRevisionBinding(guard: JobInputGuard, revisionId: string): string | null | undefined {
  const retained = retainedRevisions.get(guard)
  if (retained && retained.id !== revisionId) throw new StaleInputError()
  return retained?.lexicalForProfile
}

/** Internal AI rebuild reads require the actual retained capability, not a
 * parser proof DTO or the human local-preview permission. */
export function assertRetainedJobInput(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease,
  revisionId: string
): void {
  assertOwnedJobInput(guard, connection, vaultId, executionLease)
  const retained = retainedRevisions.get(guard)
  if (
    guards.get(guard) !== 'parser' ||
    retained?.id !== revisionId ||
    retained.lexicalForProfile !== undefined ||
    !guard.proof.persistenceScope
  )
    throw new StaleInputError()
}

/** Parser capability is issued by this owner, never inferred from a proof DTO. */
export function assertParserJobInput(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease
): void {
  assertWritableJobInput(guard, connection, vaultId, executionLease)
  if (guards.get(guard) !== 'parser') throw new StaleInputError('SOURCE_UNAUTHORIZED')
}

/** Whether this parser execution was issued for a retrieval-projection selector
 * (ordinary ingest), independent of whether a vector profile is bound. */
export function parserGuardProjects(guard: JobInputGuard): boolean {
  const selector = parserSelectors.get(guard)
  return !!selector && strategyBaseSelector(selector).includes('-projection-')
}

/** The live guard, rather than a job payload or caller selector, identifies
 * the exact source-family recipe selected for this parser execution. */
export function readParserRecipeSelection(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease,
  expectedSelector: string
) {
  assertParserJobInput(guard, connection, vaultId, executionLease)
  const selector = parserSelectors.get(guard)
  if (!selector || strategyBaseSelector(selector) !== expectedSelector) throw new Error('PARSER_RECIPE_FAMILY_MISMATCH')
  const recipe = readRecipeSelection(connection, selector)
  if (JSON.stringify(recipe) !== JSON.stringify(guard.proof.recipe)) throw new StaleInputError()
  return { selector, recipe }
}

/** Bodies are available only to the real parser attempt, never through a proof DTO. */
export function readNativeParserInput(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease
) {
  assertParserJobInput(guard, connection, vaultId, executionLease)
  const captured = observations.get(guard)
  if (!captured || !guard.proof.observation) throw new StaleInputError('SOURCE_UNAUTHORIZED')
  captured.assertCurrent()
  return structuredClone(captured.snapshot)
}

/** Fixed installed ASR paths are exposed only to the real media parser attempt. */
export function readMediaParserResources(
  guard: JobInputGuard,
  connection: Database.Database,
  vaultId: string,
  executionLease: JobExecutionLease
) {
  assertParserJobInput(guard, connection, vaultId, executionLease)
  const captured = speechResources.get(guard)
  if (!captured || !guard.proof.speech) throw new StaleInputError('SOURCE_UNAUTHORIZED')
  captured.assertCurrentSync()
  return { paths: { ...captured.paths }, proof: { ...guard.proof.speech } }
}
