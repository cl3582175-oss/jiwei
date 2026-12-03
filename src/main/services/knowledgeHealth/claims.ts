import { consumeChangePreview, replayChangeReceipt, storeChangeConfirmation } from './previewConfirm'
import {
  ClaimReadEngine,
  createClaimReadOwner,
  scopeFor,
  ReadLimit,
  readBudget,
  boundedPayload,
  rangeText,
  bindingHash,
  graphRoots,
  subjectFor,
  conflictEventSchema,
  type ClaimReadRuntime,
  type Binding,
  type BindingRow,
  type EventRow,
  type ConflictGovernanceEventRow
} from './claimReadEngine'
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import {
  ClaimReviewActionSchema,
  ClaimReviewConfirmInputSchema,
  CLAIM_REVIEW_LIMITS as LIMITS,
  ClaimModelWorkInputSchema,
  ClaimReviewPreviewSchema,
  ClaimReviewReceiptSchema,
  ClaimSubjectSchema,
  type ClaimReviewAction,
  type ClaimReviewPreview,
  type ClaimReviewReceipt,
  type ClaimReviewView,
  type ClaimSubject,
  type ClaimReviewEventView,
  type ClaimModelWork,
  type ClaimReviewHistoryPage,
  type ClaimModelJobsPage
} from '@shared/knowledgeClaims'
import { DomainIdSchema, Sha256Schema, SourceRefSchema } from '@shared/ragCore'
import { GovernanceRequestSchema, healthInputs, ReexecutionRequestSchema, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { GovernancePreview, GovernanceResult } from '@shared/knowledgeHealth'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { chatStorage } from '../ai/chatStorage'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies, messageEvidenceDependencies } from '../ai/evidenceDependencies'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { readRetainedRegisteredEvidence } from './evidenceStore'
import { readRetainedCitationLedger } from './citationLedgerReadModel'
import { readChatTrace } from './traces'
import { readReexecutionContext, readReexecutionJob } from './workService'
import { compareClaimContexts } from './conflicts'
import { notifyHealthCommit } from './notifications'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { ManualDraftSelectorSchema, type ManualDraftSelector } from '@shared/knowledgeManualDrafts'
import type { ClaimReviewDraft } from '@shared/knowledgeClaimDraft'
import { unknown } from './readModels'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
// Process-local connection identity, never a cached authorization decision.
const connections = new WeakMap<Database.Database, string>()
function policySnapshot(opened: OpenedRepresentationVault) {
  let connectionId = connections.get(opened.connection)
  if (!connectionId) {
    connectionId = uuidv7()
    connections.set(opened.connection, connectionId)
  }
  return { epoch: createKnowledgeAccess(opened.connection, opened.vaultId).policyStamp().epoch, connectionId }
}
const previewScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `change_preview:${id}`,
  lifecycle: 'semantic-review-v1'
})
type FrozenPreview = {
  schemaVersion: 'semantic-review-preview-v1'
  vaultId: string
  actor: string
  action: ClaimReviewAction
  policy: { epoch: number; connectionId: string }
  stateHash: string
  binding: Binding
  preview: ClaimReviewPreview
}
type PreviewRow = {
  id: string
  action: string
  content_hash: string
  permission_hash: string
  config_hash: string
  expires_at: number
  consumed_at: number | null
  impact_payload_id: string | null
  payload_scope_key: string | null
  availability: string
}
function namespace(opened: OpenedRepresentationVault) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
}
const mainClaimReadRuntime: ClaimReadRuntime = {
  assertNamespace: (connection, vaultId) => namespace({ connection, vaultId }),
  createAccess: createKnowledgeAccess,
  policy: policySnapshot,
  readMessage: (connection, id) => chatStorage(connection).message(id),
  contextOwner: readKnowledgeContextOwner,
  messageDependencies: messageEvidenceDependencies,
  historyDependenciesReadable: historyEvidenceDependenciesReadable,
  readTrace: readChatTrace,
  readRegisteredEvidence: readRetainedRegisteredEvidence,
  readLedger: readRetainedCitationLedger,
  readReexecutionJob,
  pageStart: healthPageStart,
  nextPage: nextHealthCursor
}
const { answer, evidence, readBinding, readEvent, modelSuggestion, reviewQuery, version, conflictAuthority, conflictEvent } =
  createClaimReadOwner(mainClaimReadRuntime)

/** Main-only, read-only capture for the independently erasable manual-form owner.
 * A current window key never substitutes for the actual answer and evidence. */
export function captureClaimManualDraftAuthority(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: Extract<ManualDraftSelector, { kind: 'claim' }>,
  draft?: ClaimReviewDraft
) {
  const selector = ManualDraftSelectorSchema.parse(raw)
  if (selector.kind !== 'claim') throw new Error('INVALID_INPUT')
  const b = readBudget(),
    actual = answer(opened, selector.messageId, b)
  if (actual.binding.answerHash !== selector.answerHash) throw new Error('CLAIM_ANSWER_CHANGED')
  const selectedText = selector.selection ? rangeText(actual.text, selector.selection, 8000) : null,
    selectedEvidence = evidence(opened, selector.messageId, selector.evidence, b),
    compared = selector.compare.map((id) => readBinding(opened, actor, { kind: 'claim', id }, b)),
    subjects = selector.subjects.map((subject) => readBinding(opened, actor, subject, b))
  if (
    draft &&
    ((draft.selection && draft.selection.text !== selectedText) ||
      !isDeepStrictEqual(selectedEvidence, draft.evidence) ||
      draft.compare.some((item, i) => item.label !== compared[i].content!.text))
  )
    throw new Error('CLAIM_EVIDENCE_CHANGED')
  const db = opened.connection,
    parents = new Set<string>()
  const collect = (sql: string, id: string) => {
    const row = db.prepare(sql).get(id) as Record<string, string | null> | undefined
    if (!row) throw new Error('CLAIM_DEPENDENCIES_UNAVAILABLE')
    Object.values(row).forEach((value) => {
      if (value) parents.add(value)
    })
  }
  for (const item of b.answers.values()) collect('SELECT query_payload_id,trace_payload_id FROM rag_runs WHERE id=?', item.binding.runId)
  for (const item of b.bindings.values()) {
    collect('SELECT binding_payload_id FROM semantic_review_bindings WHERE id=?', item.subject.id)
    if (item.subject.kind === 'claim')
      collect('SELECT claim_payload_id,condition_payload_id FROM claim_reviews WHERE id=?', item.subject.id)
  }
  for (const item of b.snapshots.values())
    collect('SELECT body_payload_id,auxiliary_payload_id FROM evidence_snapshots WHERE id=?', item.evidenceRef.evidenceId)
  return { signature: hash([actual.binding, selectedEvidence, compared, subjects]), parentIds: [...parents].sort() }
}

/** Main-only destruction preflight. Reuse the actual domain authority and
 * return body-free parent identities, never a stage registration or read grant. */
export function captureClaimRetentionOwner(opened: OpenedRepresentationVault, actor: string, raw: unknown) {
  namespace(opened)
  const budget = readBudget(),
    subject = ClaimSubjectSchema.parse(raw)
  readBinding(opened, actor, subject, budget)
  return {
    assertCurrent: () => {
      namespace(opened)
      readBinding(opened, actor, subject, readBudget())
    },
    messages: [...budget.answers.values()].map(({ binding }) => ({
      messageId: binding.messageId,
      traceId: binding.runId,
      answerHash: binding.answerHash
    })),
    evidenceIds: [...budget.snapshots.values()].map((snapshot) => snapshot.evidenceRef.evidenceId),
    subjects: [...budget.bindings.values()].map((binding) => binding.subject)
  }
}

export class ClaimReviewService {
  constructor(
    private opened: OpenedRepresentationVault,
    private actor: string
  ) {
    namespace(opened)
    z.string().trim().min(1).max(128).parse(actor)
  }
  read(raw: unknown): ClaimReviewView {
    return new ClaimReadEngine(this.opened, this.actor, mainClaimReadRuntime).read(raw)
  }
  history(raw: unknown): ClaimReviewHistoryPage {
    return new ClaimReadEngine(this.opened, this.actor, mainClaimReadRuntime).history(raw)
  }
  modelJobs(raw: unknown): ClaimModelJobsPage {
    return new ClaimReadEngine(this.opened, this.actor, mainClaimReadRuntime).modelJobs(raw)
  }
  modelWork(raw: unknown): ClaimModelWork {
    const { claimId } = ClaimModelWorkInputSchema.parse(raw)
    namespace(this.opened)
    try {
      const binding = readBinding(this.opened, this.actor, { kind: 'claim', id: claimId }),
        context = readReexecutionContext(this.opened, binding.answer!.runId),
        roots = graphRoots(binding.dependencies)
      if (
        context.state !== 'ready' ||
        !context.request ||
        context.answer.state !== 'available' ||
        !context.answer.modelTarget ||
        !roots.length
      )
        return {
          state: 'blocked',
          request: null,
          reasonCodes: context.answer.reasonCodes.length ? context.answer.reasonCodes : ['CLAIM_MODEL_CONFIGURATION_UNAVAILABLE']
        }
      const request = ReexecutionRequestSchema.parse({
        ...context.request,
        origin: { type: 'query', query: reviewQuery(binding) },
        scope: { ...context.request.scope, conversationId: binding.answer!.conversationId, hardScope: roots },
        includeAnswer: true,
        configuration: { ...context.request.configuration, modelTarget: context.answer.modelTarget }
      })
      return { state: 'ready', request, reasonCodes: ['MODEL_JUDGMENT_IS_SUGGESTION', 'WORK_PREVIEW_AND_CONFIRMATION_REQUIRED'] }
    } catch {
      return { state: 'blocked', request: null, reasonCodes: ['CLAIM_MODEL_WORK_UNAVAILABLE'] }
    }
  }
  private prepare(action: ClaimReviewAction, subject?: ClaimSubject) {
    let binding: Binding,
      expectedVersion = 0,
      conclusion: ClaimReviewEventView | null = null
    if (action.action === 'create_claim') {
      const actual = answer(this.opened, action.messageId)
      if (actual.binding.answerHash !== action.answerHash) throw new Error('CLAIM_ANSWER_CHANGED')
      if (Object.values(action.context).some((field) => 'origin' in field && field.origin !== 'human'))
        throw new Error('CLAIM_ANNOTATION_ORIGIN_INVALID')
      const ref: ClaimSubject = subject ?? { kind: 'claim', id: uuidv7() }
      binding = {
        schemaVersion: 'semantic-review-binding-v1',
        subject: ref,
        actor: this.actor,
        messageId: action.messageId,
        answer: actual.binding,
        content: {
          text: rangeText(actual.text, action.range, 8000),
          range: action.range,
          context: action.context,
          evidence: evidence(this.opened, action.messageId, action.evidence)
        },
        claimIds: [],
        parentHashes: [],
        dependencies: mergeEvidenceDependencies(ref.id, [actual.binding.dependencies]),
        comparison: null
      }
    } else if (action.action === 'compare_claims') {
      const ref: ClaimSubject = subject ?? { kind: 'conflict', id: uuidv7() },
        parents = action.claimIds.map((id) => readBinding(this.opened, this.actor, { kind: 'claim', id }))
      binding = {
        schemaVersion: 'semantic-review-binding-v1',
        subject: ref,
        actor: this.actor,
        messageId: null,
        answer: null,
        content: null,
        claimIds: [...action.claimIds],
        parentHashes: parents.map(hash),
        dependencies: mergeEvidenceDependencies(
          ref.id,
          parents.map((p) => p.dependencies)
        ),
        comparison: compareClaimContexts(parents[0].content!.context, parents[1].content!.context)
      }
    } else {
      const ref: ClaimSubject = action.action === 'model_suggestion' ? { kind: 'claim', id: action.claimId } : action.subject
      binding = readBinding(this.opened, this.actor, ref)
      expectedVersion = action.expectedVersion
      if (version(this.opened.connection, ref.id) !== expectedVersion) throw new Error('DRAFT_CONFLICT')
      if (
        action.action === 'model_suggestion' &&
        this.opened.connection
          .prepare("SELECT 1 FROM semantic_review_events WHERE binding_id=? AND kind='model_suggestion' AND job_id=?")
          .get(ref.id, action.jobId)
      )
        throw new Error('MODEL_SUGGESTION_ALREADY_IMPORTED')
      const value =
        action.action === 'model_suggestion'
          ? modelSuggestion(this.opened, this.actor, binding, action.jobId)
          : { verdict: action.verdict, note: action.note, jobId: null, runId: null }
      conclusion = {
        id: uuidv7(),
        version: expectedVersion + 1,
        kind: action.action,
        actor: this.actor,
        ...value,
        createdAt: Date.now(),
        semanticSupport: 'unverified'
      }
    }
    if (
      (binding.content && Buffer.byteLength(JSON.stringify(binding.content)) > LIMITS.contentBytes) ||
      Buffer.byteLength(JSON.stringify(binding)) > LIMITS.bindingBytes
    )
      throw new ReadLimit()
    // A human conclusion is its own source-bound annotation. It does not copy
    // prior model bodies; each model event reauthorizes its actual work owner.
    return { binding, expectedVersion, conclusion }
  }
  preview(raw: unknown): ClaimReviewPreview {
    const action = ClaimReviewActionSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    enforceClaimReviewLifetime(db, this.opened.vaultId)
    const result = db.transaction(() => {
      const { binding, expectedVersion, conclusion } = this.prepare(action),
        id = uuidv7(),
        now = Date.now(),
        policy = policySnapshot(this.opened),
        preview = ClaimReviewPreviewSchema.parse({
          previewToken: id,
          messageIds: binding.messageId
            ? [binding.messageId]
            : [
                ...new Set(
                  binding.claimIds.map((claimId) => readBinding(this.opened, this.actor, { kind: 'claim', id: claimId }).messageId)
                )
              ],
          expiresAt: now + 600000,
          action: action.action,
          subject: binding.subject,
          expectedVersion,
          content: binding.content,
          comparison: binding.comparison,
          conclusion,
          requiresConfirmation: true,
          automaticResolution: null,
          reasonCodes: ['MODEL_JUDGMENT_IS_SUGGESTION', 'NO_AUTOMATIC_KNOWLEDGE_EDIT']
        }),
        frozen: FrozenPreview = {
          schemaVersion: 'semantic-review-preview-v1',
          vaultId: this.opened.vaultId,
          actor: this.actor,
          action,
          policy,
          stateHash: bindingHash(binding),
          binding,
          preview
        },
        bytes = Buffer.from(JSON.stringify(frozen)),
        scope = previewScope(id),
        payload = putDerivedPayload(db, scope, bytes, now)
      db.prepare(
        `INSERT INTO change_previews(id,payload_scope_key,action,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at) VALUES (?,?,'semantic_review',?,?,?,?,?,'available',?)`
      ).run(
        id,
        payloadScopeKey(scope),
        payloadHash(bytes),
        hash(policy),
        hash([binding.subject, expectedVersion]),
        payload,
        preview.expiresAt,
        now
      )
      return preview
    })()
    return result
  }
  confirm(raw: unknown): ClaimReviewReceipt {
    const input = ClaimReviewConfirmInputSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    enforceClaimReviewLifetime(db, this.opened.vaultId)
    const receipt = db.transaction(() => {
      const previous = replayChangeReceipt(db, 'semantic_confirmation', this.actor, input)
      if (previous !== null) {
        const old = ClaimReviewReceiptSchema.parse(JSON.parse(previous))
        readBinding(this.opened, this.actor, old.subject)
        return old
      }
      const { row, frozen } = readPreview(this.opened, this.actor, input.previewToken),
        now = Date.now()
      if (row.consumed_at !== null || now >= row.expires_at) throw new Error('STALE_PREVIEW')
      if (!isDeepStrictEqual(policySnapshot(this.opened), frozen.policy)) throw new Error('STALE_PREVIEW')
      const current = this.prepare(frozen.action, frozen.binding.subject)
      if (bindingHash(current.binding) !== frozen.stateHash || current.expectedVersion !== frozen.preview.expectedVersion)
        throw new Error('STALE_PREVIEW')
      if (
        current.conclusion &&
        (!frozen.preview.conclusion ||
          !isDeepStrictEqual({ ...current.conclusion, id: '', createdAt: 0 }, { ...frozen.preview.conclusion, id: '', createdAt: 0 }))
      )
        throw new Error('STALE_PREVIEW')
      consumeChangePreview(db, 'semantic_review', row.id, now)
      const { binding } = frozen,
        scope = scopeFor(binding.subject)
      if (frozen.action.action === 'create_claim') {
        const claim = putDerivedPayload(db, scope, Buffer.from(binding.content!.text), now),
          context = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(binding.content!.context)), now)
        db.prepare(
          `INSERT INTO claim_reviews(id,payload_scope_key,claim_payload_id,evidence_refs,condition_payload_id,effective_time,availability,created_at) VALUES (?,?,?,'[]',?,'{}','available',?)`
        ).run(binding.subject.id, payloadScopeKey(scope), claim, context, now)
      } else if (frozen.action.action === 'compare_claims') {
        const comparison = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(binding.comparison)), now)
        db.prepare(
          `INSERT INTO conflict_groups(id,payload_scope_key,claim_refs,evidence_refs,condition_payload_id,availability,created_at) VALUES (?,?,?,'[]',?,'available',?)`
        ).run(binding.subject.id, payloadScopeKey(scope), JSON.stringify(binding.claimIds), comparison, now)
      }
      if (frozen.action.action === 'create_claim' || frozen.action.action === 'compare_claims') {
        const payload = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(binding)), now)
        db.prepare(
          `INSERT INTO semantic_review_bindings(id,claim_id,conflict_group_id,message_id,actor,payload_scope_key,binding_payload_id,availability,created_at) VALUES (?,?,?,?,?,?,?,'available',?)`
        ).run(
          binding.subject.id,
          binding.subject.kind === 'claim' ? binding.subject.id : null,
          binding.subject.kind === 'conflict' ? binding.subject.id : null,
          binding.messageId,
          this.actor,
          payloadScopeKey(scope),
          payload,
          now
        )
      }
      let nextVersion = 0
      if (frozen.preview.conclusion) {
        const event = { ...frozen.preview.conclusion, createdAt: now },
          payload = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(event)), now)
        db.prepare(
          `INSERT INTO semantic_review_events(id,binding_id,version,kind,actor,job_id,run_id,preview_id,payload_scope_key,data_payload_id,availability,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'available',?)`
        ).run(
          event.id,
          binding.subject.id,
          event.version,
          event.kind,
          this.actor,
          event.jobId,
          event.runId,
          row.id,
          payloadScopeKey(scope),
          payload,
          now
        )
        nextVersion = event.version
      }
      const result = ClaimReviewReceiptSchema.parse({ subject: binding.subject, version: nextVersion, auditId: uuidv7(), createdAt: now })
      storeChangeConfirmation(db, {
        recordType: 'semantic_confirmation',
        id: result.auditId,
        previewId: row.id,
        actor: this.actor,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        bindingId: binding.subject.id,
        requestHash: row.content_hash,
        receipt: JSON.stringify(result)
      })
      return result
    })()
    notifyHealthCommit('governance', this.opened.vaultId, [receipt.subject.id])
    return receipt
  }
}
function readPreview(opened: OpenedRepresentationVault, actor: string, id: string) {
  const row = opened.connection.prepare('SELECT * FROM change_previews WHERE id=?').get(id) as PreviewRow | undefined,
    scope = previewScope(id)
  if (
    !row ||
    row.action !== 'semantic_review' ||
    row.availability !== 'available' ||
    !row.impact_payload_id ||
    row.payload_scope_key !== payloadScopeKey(scope)
  )
    throw new Error('STALE_PREVIEW')
  const bytes = readDerivedPayload(opened.connection, row.impact_payload_id, scope)
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('STALE_PREVIEW')
  const frozen = JSON.parse(bytes.toString()) as FrozenPreview
  ClaimReviewActionSchema.parse(frozen.action)
  ClaimReviewPreviewSchema.parse(frozen.preview)
  if (
    frozen.schemaVersion !== 'semantic-review-preview-v1' ||
    frozen.vaultId !== opened.vaultId ||
    frozen.actor !== actor ||
    frozen.preview.previewToken !== id ||
    frozen.preview.expiresAt !== row.expires_at ||
    hash(frozen.policy) !== row.permission_hash ||
    hash([frozen.binding.subject, frozen.preview.expectedVersion]) !== row.config_hash ||
    bindingHash(frozen.binding) !== frozen.stateHash
  )
    throw new Error('STALE_PREVIEW')
  return { row, frozen }
}

const conflictReviewScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `change_preview:${id}`,
  lifecycle: 'conflict-governance-v1'
})
const conflictFrozenSchema = z.strictObject({
  schemaVersion: z.literal('conflict-governance-preview-v1'),
  actor: z.string().min(1).max(128),
  vaultId: z.string().min(1),
  action: GovernanceRequestSchema.refine((action) => action.type === 'conflict_review'),
  policy: z.strictObject({ epoch: z.number().int().nonnegative().safe(), connectionId: DomainIdSchema }),
  signature: Sha256Schema,
  semanticVersion: z.number().int().nonnegative().safe(),
  eventId: DomainIdSchema,
  previewToken: DomainIdSchema,
  expiresAt: z.number().int().nonnegative().safe(),
  refs: z.array(SourceRefSchema).max(20000)
})
/** Read-only facade; mutations retain the Main namespace below. */
export function readConflictGovernanceIn(opened: OpenedRepresentationVault, actor: string, groupId: string) {
  return new ClaimReadEngine(opened, actor, mainClaimReadRuntime).conflictGovernance(groupId)
}

export function previewConflictGovernanceIn(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'previewGovernance'>
): GovernancePreview {
  const action = GovernanceRequestSchema.parse(raw)
  if (action.type !== 'conflict_review') throw new Error('INVALID_INPUT')
  if (action.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  namespace(opened)
  enforceClaimReviewLifetime(opened.connection, opened.vaultId)
  return opened.connection.transaction(() => {
    const current = conflictAuthority(opened, actor, action.groupId)
    if (current.governanceVersion !== action.expectedVersion) throw new Error('DRAFT_CONFLICT')
    const token = uuidv7(),
      now = Date.now(),
      expiresAt = now + 600000,
      policy = policySnapshot(opened),
      frozen = conflictFrozenSchema.parse({
        schemaVersion: 'conflict-governance-preview-v1',
        actor,
        vaultId: opened.vaultId,
        action,
        policy,
        signature: current.signature,
        semanticVersion: current.semanticVersion,
        eventId: uuidv7(),
        previewToken: token,
        expiresAt,
        refs: current.refs
      }),
      bytes = Buffer.from(JSON.stringify(frozen)),
      scope = conflictReviewScope(token),
      stored = putDerivedPayload(opened.connection, scope, bytes, now),
      permissionHash = hash(policy),
      configurationHash = hash([action, current.signature, current.semanticVersion])
    opened.connection
      .prepare(
        "INSERT INTO change_previews(id,payload_scope_key,action,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at) VALUES(?,?,'conflict_review',?,?,?,?,?,'available',?)"
      )
      .run(token, payloadScopeKey(scope), payloadHash(bytes), permissionHash, configurationHash, stored, expiresAt, now)
    return {
      previewToken: token,
      expiresAt,
      vaultId: opened.vaultId,
      scopeHash: hash(current.refs),
      baseManifestId: null,
      permissionHash,
      configurationHash,
      action,
      impact: {
        sourceRefs: current.refs,
        semanticUnitIds: [],
        projectionIds: [],
        indexIds: [],
        evidenceBundleIds: [],
        caseIds: [],
        citationCount: unknown('CONFLICT_REVIEW_DOES_NOT_MEASURE_CITATIONS'),
        unencodedSpans: [],
        overrideConflicts: []
      }
    }
  })()
}
function readConflictGovernancePreview(opened: OpenedRepresentationVault, actor: string, token: string) {
  const row = opened.connection.prepare("SELECT * FROM change_previews WHERE id=? AND action='conflict_review'").get(token) as
      PreviewRow | undefined,
    scope = conflictReviewScope(token)
  if (!row || row.availability !== 'available' || !row.impact_payload_id || row.payload_scope_key !== payloadScopeKey(scope))
    throw new Error('STALE_PREVIEW')
  const bytes = boundedPayload(opened.connection, row.impact_payload_id, scope, readBudget())
  if (payloadHash(bytes) !== row.content_hash) throw new Error('STALE_PREVIEW')
  const frozen = conflictFrozenSchema.parse(JSON.parse(bytes.toString())),
    action = frozen.action
  if (
    action.type !== 'conflict_review' ||
    frozen.actor !== actor ||
    frozen.vaultId !== opened.vaultId ||
    action.vaultId !== opened.vaultId ||
    frozen.previewToken !== token ||
    frozen.expiresAt !== row.expires_at ||
    hash(frozen.policy) !== row.permission_hash ||
    hash([action, frozen.signature, frozen.semanticVersion]) !== row.config_hash
  )
    throw new Error('STALE_PREVIEW')
  return { row, frozen, action }
}
export function confirmConflictGovernanceIn(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'confirmGovernance'>
): GovernanceResult {
  const input = healthInputs.confirmGovernance.parse(raw),
    db = opened.connection
  namespace(opened)
  enforceClaimReviewLifetime(db, opened.vaultId)
  const result = db.transaction(() => {
    const old = db
      .prepare('SELECT * FROM conflict_governance_events WHERE actor=? AND (preview_id=? OR idempotency_key=?)')
      .all(actor, input.previewToken, input.idempotencyKey) as ConflictGovernanceEventRow[]
    if (old.length) {
      if (old.length !== 1 || old[0].preview_id !== input.previewToken || old[0].idempotency_key !== input.idempotencyKey)
        throw new Error('STALE_PREVIEW')
      conflictEvent(opened, actor, old[0])
      return { auditId: old[0].id, changedIds: [old[0].group_id], sequence: old[0].version }
    }
    const { row, frozen, action } = readConflictGovernancePreview(opened, actor, input.previewToken),
      current = conflictAuthority(opened, actor, action.groupId),
      now = Date.now()
    if (
      row.consumed_at !== null ||
      row.expires_at <= now ||
      !isDeepStrictEqual(policySnapshot(opened), frozen.policy) ||
      current.signature !== frozen.signature ||
      current.semanticVersion !== frozen.semanticVersion ||
      current.governanceVersion !== action.expectedVersion ||
      !isDeepStrictEqual(current.refs, frozen.refs)
    )
      throw new Error('STALE_PREVIEW')
    consumeChangePreview(db, 'conflict_review', row.id, now)
    const event = conflictEventSchema.parse({
        schemaVersion: 'conflict-governance-event-v1',
        id: frozen.eventId,
        groupId: action.groupId,
        version: action.expectedVersion + 1,
        semanticVersion: current.semanticVersion,
        actor,
        conclusion: action.conclusion,
        reason: action.reason,
        createdAt: now
      }),
      scope = scopeFor(current.binding.subject),
      stored = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(event)), now)
    db.prepare(
      "INSERT INTO conflict_governance_events(id,group_id,version,semantic_version,actor,preview_id,idempotency_key,request_hash,payload_scope_key,data_payload_id,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'available',?)"
    ).run(
      event.id,
      action.groupId,
      event.version,
      event.semanticVersion,
      actor,
      row.id,
      input.idempotencyKey,
      row.content_hash,
      payloadScopeKey(scope),
      stored,
      now
    )
    return { auditId: event.id, changedIds: [action.groupId], sequence: event.version }
  })()
  try {
    notifyHealthCommit('governance', opened.vaultId, result.changedIds)
  } catch {
    /* The committed event is the recovery receipt. */
  }
  return result
}

/** Called by the existing lifecycle owner on revocation/retention/context end.
 * Reads remain pure; cleanup erases derived bodies while preserving audit IDs. */
export function enforceClaimReviewLifetime(connection: Database.Database, vaultId: string): void {
  const opened = { connection, vaultId }
  namespace(opened)
  if (!connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='semantic_review_bindings'").get()) return
  for (const kind of ['claim_id', 'conflict_group_id'] as const) {
    let after = ''
    for (;;) {
      const rows = connection
        .prepare(
          `SELECT * FROM semantic_review_bindings WHERE ${kind} IS NOT NULL AND binding_payload_id IS NOT NULL AND id>? ORDER BY id LIMIT 32`
        )
        .all(after) as BindingRow[]
      if (!rows.length) break
      for (const row of rows) {
        try {
          readBinding(opened, row.actor, subjectFor(row))
        } catch (error) {
          if (!(error instanceof ReadLimit)) purgeDerivedScope(connection, scopeFor(subjectFor(row)))
        }
      }
      after = rows.at(-1)!.id
    }
  }
  let afterEvent = ''
  for (;;) {
    const rows = connection
      .prepare('SELECT * FROM semantic_review_events WHERE data_payload_id IS NOT NULL AND id>? ORDER BY id LIMIT 32')
      .all(afterEvent) as EventRow[]
    if (!rows.length) break
    for (const row of rows) {
      try {
        const owner = connection.prepare('SELECT * FROM semantic_review_bindings WHERE id=?').get(row.binding_id) as BindingRow | undefined
        if (!owner) throw new Error('CLAIM_REVIEW_UNAVAILABLE')
        readEvent(opened, row.actor, readBinding(opened, row.actor, subjectFor(owner)), row)
      } catch (error) {
        if (error instanceof ReadLimit) continue
        connection.transaction(() => {
          connection.prepare("UPDATE semantic_review_events SET data_payload_id=NULL,availability='unavailable' WHERE id=?").run(row.id)
          connection
            .prepare(
              `DELETE FROM derived_payloads WHERE id=? AND scope_key=?
            AND NOT EXISTS(SELECT 1 FROM semantic_review_events WHERE data_payload_id=?)
            AND NOT EXISTS(SELECT 1 FROM semantic_review_bindings WHERE binding_payload_id=?)
            AND NOT EXISTS(SELECT 1 FROM claim_reviews WHERE claim_payload_id=? OR condition_payload_id=? OR machine_suggestion_payload_id=? OR human_conclusion_payload_id=?)
            AND NOT EXISTS(SELECT 1 FROM conflict_groups WHERE condition_payload_id=? OR machine_suggestion_payload_id=? OR human_conclusion_payload_id=?)`
            )
            .run(row.data_payload_id, row.payload_scope_key, ...Array(9).fill(row.data_payload_id))
        })()
      }
    }
    afterEvent = rows.at(-1)!.id
  }
  const previews = connection
    .prepare("SELECT id FROM change_previews WHERE action='semantic_review' AND impact_payload_id IS NOT NULL")
    .all() as { id: string }[]
  for (const row of previews) {
    try {
      // This is Main-only maintenance, not caller-supplied authorization.
      const bytesRow = connection
          .prepare('SELECT d.bytes FROM change_previews p JOIN derived_payloads d ON d.id=p.impact_payload_id WHERE p.id=?')
          .get(row.id) as { bytes: Buffer },
        actor = (JSON.parse(bytesRow.bytes.toString()) as FrozenPreview).actor,
        { frozen } = readPreview(opened, actor, row.id)
      if (Date.now() >= frozen.preview.expiresAt) throw new Error('STALE_PREVIEW')
      if (frozen.action.action === 'create_claim') {
        const actual = answer(opened, frozen.action.messageId)
        if (!isDeepStrictEqual(actual.binding, frozen.binding.answer)) throw new Error('CLAIM_ANSWER_CHANGED')
        evidence(opened, frozen.action.messageId, frozen.action.evidence)
      } else if (frozen.action.action === 'compare_claims') {
        for (const id of frozen.action.claimIds) readBinding(opened, actor, { kind: 'claim', id })
      } else {
        const binding = readBinding(opened, actor, frozen.binding.subject)
        if (frozen.action.action === 'model_suggestion') modelSuggestion(opened, actor, binding, frozen.action.jobId)
      }
    } catch {
      purgeDerivedScope(connection, previewScope(row.id))
    }
  }
  if (connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conflict_governance_events'").get()) {
    const rows = connection
      .prepare(
        "SELECT p.id,p.impact_payload_id,p.payload_scope_key,length(d.bytes) bytes FROM change_previews p LEFT JOIN derived_payloads d ON d.id=p.impact_payload_id WHERE p.action='conflict_review' AND p.impact_payload_id IS NOT NULL"
      )
      .all() as { id: string; impact_payload_id: string; payload_scope_key: string; bytes: number | null }[]
    for (const row of rows) {
      try {
        if (row.bytes === null || row.bytes > LIMITS.bindingBytes) throw new Error('STALE_PREVIEW')
        const bytes = readDerivedPayload(connection, row.impact_payload_id, conflictReviewScope(row.id))
        if (!bytes) throw new Error('STALE_PREVIEW')
        const actor = conflictFrozenSchema.parse(JSON.parse(bytes.toString())).actor,
          { frozen, action } = readConflictGovernancePreview(opened, actor, row.id)
        if (Date.now() >= frozen.expiresAt) throw new Error('STALE_PREVIEW')
        conflictAuthority(opened, actor, action.groupId)
      } catch (error) {
        if (!(error instanceof ReadLimit)) purgeDerivedScope(connection, conflictReviewScope(row.id))
      }
    }
  }
}
