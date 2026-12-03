import { z } from 'zod'
import {
  ManualFormSelectorSchema,
  ManualFormDataByBucketSchema,
  manualFormBucketForKind,
  type ManualFormSelector
} from '@shared/knowledgeManualForms'
import { SourceRefSchema, DomainIdSchema, LegacyIdSchema, Sha256Schema, RetentionGrantSchema, type SourceRef } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { readCurrentUserId } from '../device'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import {
  captureManualDatasetOwner,
  captureManualDatasetEdits,
  readFrozenDataset,
  captureManualFeedbackCaseSeed,
  ManualDatasetLifetimeSchema,
  assertManualDatasetLifetime
} from './datasets'
import { captureManualFeedbackOwner, captureManualFeedbackRecord, feedbackMessageOwner, authorizeFeedbackReferences } from './feedback'
import { readAnswerEvidence } from './answerEvidence'
import { captureManualGatePolicy } from './gateContext'
import { PublicationOwner } from './publication'
import { captureManualEvaluationDefinition } from './evaluationDefinitions'
import { captureManualJudgeReviewOwner, ManualJudgeReviewLifetimeSchema, assertManualJudgeReviewLifetime } from './judgeCalibration'
import { captureManualAttributionOwner, ManualAttributionLifetimeSchema, assertManualAttributionLifetime } from './attribution'
import { assertOriginalRetentionBinding, type OriginalRetentionBinding } from './sourceInput'
import { historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { chatStorage } from '../ai/chatStorage'

const originalSchema = z.strictObject({
    proof: z.strictObject({
      root: SourceRefSchema,
      sourceEpoch: z.number().int().nonnegative().safe(),
      snapshotHash: Sha256Schema,
      inputHash: Sha256Schema
    }),
    assetIdentity: z.string().nullable()
  }),
  grantSchema = z.strictObject({
    class: z.enum(['source', 'conversation', 'project']),
    expiresAt: RetentionGrantSchema.shape.expiresAt,
    bodyStorage: z.literal('persistent'),
    grantRef: LegacyIdSchema
  }),
  feedbackSeedSchema = z.strictObject({
    messageId: LegacyIdSchema,
    feedbackId: DomainIdSchema,
    versionId: DomainIdSchema,
    contentHash: Sha256Schema
  })
export const ManualFormLifetimeSchema = z.strictObject({
  schemaVersion: z.literal('manual-form-lifetime-v1'),
  roots: z.array(SourceRefSchema).max(1000),
  originals: z.array(originalSchema).max(1000),
  rootGrants: z
    .array(z.strictObject({ rootRef: SourceRefSchema, conversationId: LegacyIdSchema.nullable(), grant: grantSchema }))
    .max(2000),
  contexts: z.array(z.strictObject({ messageId: LegacyIdSchema, conversationId: LegacyIdSchema, fingerprint: Sha256Schema })).max(1000),
  datasets: z.array(z.lazy(() => ManualDatasetLifetimeSchema)).max(1000),
  feedbackSeeds: z.array(feedbackSeedSchema).max(1000),
  judgeReviews: z.array(z.lazy(() => ManualJudgeReviewLifetimeSchema)).max(32),
  attributions: z.array(z.lazy(() => ManualAttributionLifetimeSchema)).max(32),
  parents: z.array(z.strictObject({ id: DomainIdSchema, scope_key: z.string().min(1).max(2048), content_hash: Sha256Schema })).max(20000),
  messageIds: z.array(LegacyIdSchema).max(1000),
  conversationIds: z.array(LegacyIdSchema).max(1000),
  datasetVersionIds: z.array(DomainIdSchema).max(1000),
  evalRunIds: z.array(DomainIdSchema).max(1000),
  studyIds: z.array(DomainIdSchema).max(1000),
  executionAttemptIds: z.array(DomainIdSchema).max(1000)
})
export type ManualFormLifetime = z.infer<typeof ManualFormLifetimeSchema>

export interface ManualFormAuthority {
  signature: string
  parentIds: string[]
  /** Body-free maintenance hints, never an authorization grant. The lifetime
   * owner can recapture asynchronously before a guarded synchronous erasure. */
  lifetime: ManualFormLifetime
  assertCurrent(): void
}
type Owner = { identity: unknown; parentIds: string[]; assertCurrent(): void }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'policyEpoch')
        .map(([key, item]) => [key, stable(item)])
    )
  return value
}
function current(opened: OpenedRepresentationVault, actor: string) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  if (!actor || actor !== readCurrentUserId()) throw new Error('RESTRICTED')
}
function contextProof(opened: OpenedRepresentationVault, messageId: string) {
  const message = feedbackMessageOwner(opened.connection, messageId, true),
    owner = readKnowledgeContextOwner(opened.connection, message.conversationId)
  if (
    !owner ||
    owner.incognito ||
    !authorizeFeedbackReferences(opened.connection, opened.vaultId, message, []).persistent ||
    !historyEvidenceDependenciesReadable(message.context, message.conversationId, opened.connection, true)
  )
    throw new Error('RESTRICTED')
  return {
    messageId,
    conversationId: message.conversationId,
    fingerprint: payloadHash(
      JSON.stringify({
        id: message.id,
        conversationId: message.conversationId,
        content: message.content,
        context: message.context,
        citations: message.citations,
        role: message.role,
        status: message.status
      })
    )
  }
}
/** Pre-body, synchronous current authorization. Stored facts identify exactly
 * which owners to reread; they cannot grant access by themselves. */
export function assertManualFormLifetime(opened: OpenedRepresentationVault, actor: string, rawSelector: unknown, raw: unknown): void {
  const selector = ManualFormSelectorSchema.parse(rawSelector),
    proof = ManualFormLifetimeSchema.parse(raw)
  current(opened, actor)
  if (selector.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const access = createKnowledgeAccess(opened.connection, opened.vaultId),
    rootKeys = new Set(proof.roots.map((root) => JSON.stringify(root)))
  for (const root of proof.roots)
    if (
      root.vaultId !== opened.vaultId ||
      !proof.rootGrants.some((item) => JSON.stringify(item.rootRef) === JSON.stringify(root)) ||
      !proof.originals.some((item) => JSON.stringify(item.proof.root) === JSON.stringify(root))
    )
      throw new Error('RESTRICTED')
  for (const item of proof.rootGrants) {
    if (!rootKeys.has(JSON.stringify(item.rootRef))) throw new Error('RESTRICTED')
    const grant = access.authorize({
      rootRef: item.rootRef,
      purpose: 'persistence',
      sink: { type: 'local' },
      conversationId: item.conversationId
    })
    if (grant.decision !== 'allowed' || JSON.stringify(grantSchema.parse(stable(grant.retention))) !== JSON.stringify(item.grant))
      throw new Error('RESTRICTED')
  }
  for (const original of proof.originals) {
    if (!rootKeys.has(JSON.stringify(original.proof.root))) throw new Error('RESTRICTED')
    assertOriginalRetentionBinding(opened, original)
  }
  for (const context of proof.contexts)
    if (JSON.stringify(contextProof(opened, context.messageId)) !== JSON.stringify(context)) throw new Error('RESTRICTED')
  for (const id of proof.messageIds) if (!proof.contexts.some((item) => item.messageId === id)) throw new Error('RESTRICTED')
  for (const id of proof.conversationIds)
    if (
      !proof.contexts.some((item) => item.conversationId === id) ||
      !chatStorage(opened.connection).conversation(id) ||
      !readKnowledgeContextOwner(opened.connection, id)
    )
      throw new Error('RESTRICTED')
  for (const dataset of proof.datasets) assertManualDatasetLifetime(opened, dataset)
  for (const seed of proof.feedbackSeeds) captureManualFeedbackCaseSeed(opened.connection, opened.vaultId, seed)
  for (const id of proof.datasetVersionIds)
    if (!proof.datasets.some((item) => item.versionId === id) && !proof.feedbackSeeds.some((item) => item.versionId === id))
      throw new Error('RESTRICTED')
  for (const review of proof.judgeReviews) assertManualJudgeReviewLifetime(opened, actor, review)
  for (const attribution of proof.attributions) assertManualAttributionLifetime(opened, actor, attribution)
  for (const id of proof.evalRunIds) if (!proof.attributions.some((item) => item.retention.runId === id)) throw new Error('RESTRICTED')
  for (const id of proof.studyIds) if (!proof.judgeReviews.some((item) => item.studyId === id)) throw new Error('RESTRICTED')
  for (const id of proof.executionAttemptIds)
    if (!proof.judgeReviews.some((item) => item.executionAttemptId === id)) throw new Error('RESTRICTED')
  switch (selector.kind) {
    case 'independentMediaReference':
      if (
        selector.ref.vaultId !== opened.vaultId ||
        selector.ref.entityType !== 'source' ||
        !proof.originals.some(
          (original) =>
            JSON.stringify(original.proof.root) === JSON.stringify(selector.ref) && original.proof.snapshotHash === selector.originalHash
        )
      )
        throw new Error('RESTRICTED')
      break
    case 'dataset': {
      const target = selector.target
      if (
        target.type === 'version' &&
        !proof.datasets.some(
          (item) =>
            item.versionId === target.versionId &&
            item.datasetId === target.datasetId &&
            item.contentHash === target.contentHash &&
            item.version === target.expectedVersion
        )
      )
        throw new Error('RESTRICTED')
      break
    }
    case 'gatePolicy':
      if (!proof.datasets.some((item) => item.versionId === selector.datasetVersionId && item.datasetId === selector.datasetId))
        throw new Error('RESTRICTED')
      captureManualGatePolicy(opened, selector.basePolicyVersion).assertCurrent()
      break
    case 'evaluationRun':
      new PublicationOwner(opened, actor).candidateVersion(selector.candidateManifestId)
      if (!proof.datasets.some((item) => item.versionId === selector.datasetVersionId)) throw new Error('RESTRICTED')
      captureManualGatePolicy(opened, selector.gatePolicyVersion).assertCurrent()
      if (selector.configurationId) captureManualEvaluationDefinition(opened, { configurationId: selector.configurationId }).assertCurrent()
      break
    case 'judgeStudy':
      if (!proof.datasets.some((item) => item.versionId === selector.datasetVersionId)) throw new Error('RESTRICTED')
      captureManualEvaluationDefinition(opened, { metricVersion: selector.metricVersion }).assertCurrent()
      break
    case 'judgeHumanReview':
      if (!proof.judgeReviews.some((item) => item.studyId === selector.studyId && item.executionAttemptId === selector.executionAttemptId))
        throw new Error('RESTRICTED')
      break
    case 'evaluationAttribution':
      if (!proof.attributions.some((item) => item.resultId === selector.resultId && item.retention.runId === selector.evalRunId))
        throw new Error('RESTRICTED')
      break
    case 'feedback':
      if (!proof.contexts.some((item) => item.messageId === selector.messageId)) throw new Error('RESTRICTED')
      break
    case 'feedbackCase':
      if (!proof.contexts.some((item) => item.messageId === selector.messageId)) throw new Error('RESTRICTED')
      captureManualFeedbackRecord(opened.connection, opened.vaultId, selector.messageId, selector.feedbackId).assertCurrent()
      if (
        selector.seed &&
        !proof.feedbackSeeds.some(
          (item) =>
            item.versionId === selector.seed!.versionId &&
            item.contentHash === selector.seed!.contentHash &&
            item.messageId === selector.messageId &&
            item.feedbackId === selector.feedbackId
        )
      )
        throw new Error('RESTRICTED')
      break
    case 'evaluationDefinition':
      break
  }
  let bytes = 0
  for (const parent of proof.parents) {
    const row = opened.connection
      .prepare('SELECT id,scope_key,content_hash,length(bytes) n FROM derived_payloads WHERE id=?')
      .get(parent.id) as { id: string; scope_key: string; content_hash: string; n: number } | undefined
    if (!row || row.scope_key !== parent.scope_key || row.content_hash !== parent.content_hash) throw new Error('NO_PAYLOAD')
    bytes += row.n
    if (bytes > 64 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
    const blob = opened.connection.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(parent.id) as { bytes: Buffer }
    if (payloadHash(blob.bytes) !== parent.content_hash) throw new Error('NO_PAYLOAD')
  }
}
/** Capture outside a SQLite transaction. No preview/token/task/cleanup is
 * produced. Caller must run assertCurrent after await and again before commit. */
export async function captureManualFormAuthority(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown,
  rawData?: unknown
): Promise<ManualFormAuthority> {
  const selector = ManualFormSelectorSchema.parse(raw)
  current(opened, actor)
  if (selector.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  if (opened.connection.inTransaction) throw new Error('INVALID_INPUT')
  const access = createKnowledgeAccess(opened.connection, opened.vaultId),
    epoch = access.policyStamp().epoch,
    owners: Owner[] = [],
    rootGrantContexts = new Map<string, { rootRef: SourceRef; conversationId: string | null }>(),
    roots = new Map<string, SourceRef>(),
    originals = new Map<string, OriginalRetentionBinding>(),
    lifetime: ManualFormAuthority['lifetime'] = {
      schemaVersion: 'manual-form-lifetime-v1',
      rootGrants: [],
      contexts: [],
      datasets: [],
      feedbackSeeds: [],
      judgeReviews: [],
      attributions: [],
      parents: [],
      roots: [],
      originals: [],
      messageIds: [],
      conversationIds: [],
      datasetVersionIds: [],
      evalRunIds: [],
      studyIds: [],
      executionAttemptIds: []
    },
    data = rawData === undefined ? undefined : ManualFormDataByBucketSchema[manualFormBucketForKind[selector.kind]].parse(rawData),
    add = (owner: Owner) => {
      owners.push(owner)
    },
    sourceFacts = (value: { roots: SourceRef[]; bindings: OriginalRetentionBinding[] }, conversationId: string | null = null) => {
      for (const root of value.roots) {
        roots.set(JSON.stringify(root), root)
        rootGrantContexts.set(JSON.stringify([root, conversationId]), { rootRef: root, conversationId })
      }
      for (const binding of value.bindings) originals.set(JSON.stringify(binding.proof.root), binding)
    },
    datasetOwner = async (versionId: string) => {
      const captured = await captureManualDatasetOwner(opened, versionId)
      add(captured)
      sourceFacts(captured)
      lifetime.datasetVersionIds.push(versionId)
      lifetime.datasets.push(captured.lifetime)
      return captured
    },
    feedbackOwner = async (messageId: string, refs: string[]) => {
      const captured = await captureManualFeedbackOwner(opened.connection, opened.vaultId, messageId, refs)
      const check = () => {
        captured.assertCurrent()
        if (readAnswerEvidence(opened.connection, opened.vaultId, messageId).state === 'restricted') throw new Error('RESTRICTED')
      }
      check()
      add({ ...captured, assertCurrent: check })
      lifetime.messageIds.push(messageId)
      lifetime.conversationIds.push(captured.identity.conversationId)
      sourceFacts(captured, captured.identity.conversationId)
    }
  switch (selector.kind) {
    case 'independentMediaReference': {
      if (selector.ref.vaultId !== opened.vaultId || selector.ref.entityType !== 'source') throw new Error('RESTRICTED')
      const captured = await captureManualDatasetEdits(opened, [{ scope: [selector.ref], expectedEvidence: [] }])
      if (captured.bindings.length !== 1 || captured.bindings[0].proof.snapshotHash !== selector.originalHash)
        throw new Error('STALE_INPUT')
      if (data) {
        const value = ManualFormDataByBucketSchema.independentMediaReferenceDrafts.parse(data)
        if (value.originalHash !== selector.originalHash || value.referenceId !== selector.referenceId) throw new Error('INVALID_INPUT')
      }
      add(captured)
      sourceFacts(captured)
      break
    }
    case 'evaluationDefinition':
      break
    case 'gatePolicy': {
      const dataset = await datasetOwner(selector.datasetVersionId)
      if (dataset.datasetId !== selector.datasetId) throw new Error('RESTRICTED')
      if (data && ManualFormDataByBucketSchema.gatePolicyDrafts.parse(data).basePolicyVersion !== selector.basePolicyVersion)
        throw new Error('INVALID_INPUT')
      add(captureManualGatePolicy(opened, selector.basePolicyVersion))
      break
    }
    case 'evaluationRun': {
      const read = () => {
          new PublicationOwner(opened, actor).candidateVersion(selector.candidateManifestId)
          const manifest = new RepresentationStore(opened).getManifest({ vaultId: opened.vaultId, id: selector.candidateManifestId })
          return {
            ref: manifest.ref,
            roots: manifest.roots,
            baseManifestId: manifest.baseManifestId,
            purpose: manifest.purpose,
            lexicalBinding: manifest.lexicalBinding,
            vectorBinding: manifest.vectorBinding
          }
        },
        manifest = read(),
        fingerprint = payloadHash(JSON.stringify(manifest))
      add({
        identity: manifest,
        parentIds: [],
        assertCurrent() {
          if (payloadHash(JSON.stringify(read())) !== fingerprint) throw new Error('STALE_INPUT')
        }
      })
      const manifestSources = await captureManualDatasetEdits(opened, [
        {
          scope: manifest.roots.map((root) =>
            SourceRefSchema.parse({ vaultId: opened.vaultId, entityType: root.rootType, entityId: root.rootId })
          ),
          expectedEvidence: []
        }
      ])
      add(manifestSources)
      sourceFacts(manifestSources)
      const frozen = await readFrozenDataset(opened, { versionId: selector.datasetVersionId })
      if (frozen.cases.some((value) => value.availability === 'restricted')) throw new Error('RESTRICTED')
      if (frozen.cases.some((value) => value.availability !== 'available' || !value.data)) throw new Error('NO_PAYLOAD')
      owners.push({ identity: { frozen: frozen.versionHash }, parentIds: [], assertCurrent: frozen.assertCurrent })
      await datasetOwner(selector.datasetVersionId)
      add(captureManualGatePolicy(opened, selector.gatePolicyVersion))
      if (selector.configurationId) add(captureManualEvaluationDefinition(opened, { configurationId: selector.configurationId }))
      break
    }
    case 'judgeStudy': {
      const frozen = await readFrozenDataset(opened, { versionId: selector.datasetVersionId })
      if (frozen.cases.some((value) => value.availability === 'restricted')) throw new Error('RESTRICTED')
      if (frozen.cases.some((value) => value.availability !== 'available' || !value.data)) throw new Error('NO_PAYLOAD')
      add({ identity: { frozen: frozen.versionHash }, parentIds: [], assertCurrent: frozen.assertCurrent })
      const captured = await datasetOwner(selector.datasetVersionId)
      if (
        data &&
        Object.keys(ManualFormDataByBucketSchema.judgeStudyDrafts.parse(data).groups).some((id) => !captured.caseIds.includes(id))
      )
        throw new Error('RESTRICTED')
      add(captureManualEvaluationDefinition(opened, { metricVersion: selector.metricVersion }))
      break
    }
    case 'judgeHumanReview': {
      const captured = await captureManualJudgeReviewOwner(opened, actor, selector.studyId, selector.executionAttemptId)
      add(captured)
      if (data) {
        const pending = ManualFormDataByBucketSchema.judgeHumanReviewDrafts.parse(data).pendingSubmission
        if (pending && pending.expectedVersion !== selector.expectedVersion) throw new Error('INVALID_INPUT')
      }
      lifetime.studyIds.push(selector.studyId)
      lifetime.executionAttemptIds.push(selector.executionAttemptId)
      lifetime.judgeReviews.push(captured.lifetime)
      lifetime.messageIds.push(captured.identity.messageId)
      lifetime.conversationIds.push(captured.identity.conversationId)
      await datasetOwner(captured.identity.study.dataset_version_id)
      break
    }
    case 'evaluationAttribution': {
      if (data) {
        const value = ManualFormDataByBucketSchema.evaluationAttributionDrafts.parse(data)
        if (
          value.expectedVersion !== selector.expectedVersion ||
          value.evalRunId !== selector.evalRunId ||
          value.resultId !== selector.resultId
        )
          throw new Error('INVALID_INPUT')
      }
      const captured = await captureManualAttributionOwner(opened, actor, selector.evalRunId, selector.resultId)
      add(captured)
      await datasetOwner(captured.datasetVersionId)
      lifetime.evalRunIds.push(selector.evalRunId)
      lifetime.attributions.push(captured.lifetime)
      if (captured.identity.messageId) lifetime.messageIds.push(captured.identity.messageId)
      if (captured.identity.conversationId) lifetime.conversationIds.push(captured.identity.conversationId)
      break
    }
    case 'feedback': {
      const value = data ? ManualFormDataByBucketSchema.feedbackDrafts.parse(data) : null
      await feedbackOwner(selector.messageId, value?.evidenceRefs ?? [])
      break
    }
    case 'feedbackCase': {
      const value = data ? ManualFormDataByBucketSchema.feedbackCaseDrafts.parse(data) : null
      await feedbackOwner(selector.messageId, value?.evidenceRefs ?? [])
      add(captureManualFeedbackRecord(opened.connection, opened.vaultId, selector.messageId, selector.feedbackId))
      if (selector.seed) {
        add(
          captureManualFeedbackCaseSeed(opened.connection, opened.vaultId, {
            messageId: selector.messageId,
            feedbackId: selector.feedbackId,
            ...selector.seed
          })
        )
        lifetime.datasetVersionIds.push(selector.seed.versionId)
        lifetime.feedbackSeeds.push({ messageId: selector.messageId, feedbackId: selector.feedbackId, ...selector.seed })
      }
      break
    }
    case 'dataset': {
      if (selector.target.type === 'version') {
        const captured = await datasetOwner(selector.target.versionId)
        if (
          captured.datasetId !== selector.target.datasetId ||
          captured.contentHash !== selector.target.contentHash ||
          captured.version !== selector.target.expectedVersion
        )
          throw new Error('RESTRICTED')
      }
      if (data) {
        const form = ManualFormDataByBucketSchema.datasetFormDrafts.parse(data),
          cases = form.cases.map((row) => ({ scope: row.value.scope, expectedEvidence: row.value.expectedEvidence }))
        // Canonical value remains the authorized seed. Unfinished JSON stays
        // raw user input and grants no source/gold authority until real save.
        for (const row of form.cases) {
          const parsedScope = parseJson(row.scope, z.array(SourceRefSchema).max(200).nullable())
          const parsedGold = parseJson(
            row.gold,
            ManualFormDataByBucketSchema.datasetFormDrafts.shape.cases.element.shape.value.shape.expectedEvidence
          )
          if (parsedScope !== undefined) cases.push({ scope: parsedScope, expectedEvidence: [] })
          if (parsedGold !== undefined) cases.push({ scope: null, expectedEvidence: parsedGold })
        }
        const edited = await captureManualDatasetEdits(opened, cases)
        add(edited)
        sourceFacts(edited)
      }
      break
    }
  }
  const parentIds = [...new Set(owners.flatMap((value) => value.parentIds))].sort()
  if (parentIds.length > 20000) throw new Error('RESOURCE_LIMIT')
  const parentRows = () =>
      parentIds.map((id) => {
        const row = opened.connection.prepare('SELECT id,scope_key,content_hash FROM derived_payloads WHERE id=?').get(id)
        if (!row) throw new Error('NO_PAYLOAD')
        return row
      }),
    parents = parentRows(),
    parentHash = payloadHash(JSON.stringify(parents)),
    assertCurrent = () => {
      current(opened, actor)
      if (access.policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
      for (const owner of owners) owner.assertCurrent()
      if (payloadHash(JSON.stringify(parentRows())) !== parentHash) throw new Error('STALE_INPUT')
    }
  assertCurrent()
  lifetime.roots = [...roots.values()]
  lifetime.originals = [...originals.values()]
  for (const field of ['messageIds', 'conversationIds', 'datasetVersionIds', 'evalRunIds', 'studyIds', 'executionAttemptIds'] as const)
    lifetime[field] = [...new Set(lifetime[field])].sort()
  lifetime.contexts = lifetime.messageIds.map((id) => contextProof(opened, id))
  lifetime.parents = parents as ManualFormLifetime['parents']
  lifetime.rootGrants = [...rootGrantContexts.values()].map((item) => {
    const grant = access.authorize({
      rootRef: item.rootRef,
      purpose: 'persistence',
      sink: { type: 'local' },
      conversationId: item.conversationId
    })
    if (grant.decision !== 'allowed') throw new Error('RESTRICTED')
    return { ...item, grant: grantSchema.parse(stable(grant.retention)) }
  })
  const checkedLifetime = ManualFormLifetimeSchema.parse(lifetime)
  assertManualFormLifetime(opened, actor, selector, checkedLifetime)
  return {
    signature: payloadHash(
      JSON.stringify(stable({ actor, vaultId: opened.vaultId, selector, owners: owners.map((value) => value.identity), parents }))
    ),
    parentIds,
    lifetime: checkedLifetime,
    assertCurrent
  }
}
function parseJson<T>(text: string, schema: z.ZodType<T>): T | undefined {
  try {
    const value = schema.safeParse(JSON.parse(text))
    return value.success ? value.data : undefined
  } catch {
    return undefined
  }
}
export type { ManualFormSelector }
