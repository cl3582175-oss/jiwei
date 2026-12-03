import type Database from 'better-sqlite3'
import type { SourceRef } from '@shared/ragCore'
import type { ContextPlanRecord } from '../ai/contextPlan'
import { assertPreparedContextPlan } from '../ai/contextPlan'
import { dialog } from 'electron'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { payloadHash } from '../../db/derivedPayloads'
import { getSqlite } from '../../db'
import { readQuery } from '../../db/readQuery'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess, endpointIdentity, readKnowledgeContextOwner, type AccessRequest } from './access'
import { chatStorage } from '../ai/chatStorage'
import { graphEvidenceRoots, messageEvidenceDependencies, noteEvidenceDependencyGraphs } from '../ai/evidenceDependencies'
import { sourceEvidenceDependencyGraphs } from '../sourceEvidence'
import { INPUT_LINEAGE_PROTOCOL, type EvidenceDependencyGraph } from '@shared/ragCore'
import { readOpenedNoteState } from '../noteStoredState'
import { currentRun } from '../agent/context'
import { checkBudget } from '../agent/usage'
import { DEFAULT_BUDGET } from '@shared/agent'
import { readModelPhysicalSend, type ModelPhysicalSend } from '../ai/evidenceCapture'
import {
  assertEvaluationScoringLease,
  consumeEvaluationJudgeSend as reserveEvaluationScoringSend,
  type EvaluationScoringLease
} from './evaluationScoring'
import { resolveIndependentJudge } from './judgeInput'

export interface EvaluationJudgeFileRef {
  path: string
  sha256: string
}
export interface EvaluationJudgeCase {
  caseId: string
  conversationId: string
  messageId: string
  inputHash: string
  systemHash: string
  userHash: string
  plan: ContextPlanRecord
}
/** Returned only by a Main producer's private WeakMap verifier. The producer
 * reconstructs its evaluation protocol, independent originals and rubric. */
export interface EvaluationJudgeRunSnapshot {
  connection: Database.Database
  vaultId: string
  planRef: EvaluationJudgeFileRef
  dataset: EvaluationJudgeFileRef & { datasetHash: string; caseIds: readonly string[] }
  ownerHash: string
  rubricHash: string
  providerId: string
  endpointIdentity: string
  model: 'deepseek-flash'
  effort: 'high'
  cases: readonly EvaluationJudgeCase[]
  sources: readonly { rootRef: SourceRef; revisionId: string; original: EvaluationJudgeFileRef }[]
  signal: AbortSignal
  expiresAt: number
}
export interface EvaluationJudgeOutcome {
  caseId: string
  inputHash: string
  physicalSendId: string
  /** Actual completed Main request result, never a caller-supplied error flag. */
  finishReason: string
  kind: 'valid' | 'unknown' | 'malformed'
  errorCode?: string
  repair?: { systemHash: string; userHash: string; plan: ContextPlanRecord }
}
export interface EvaluationJudgeOwnerProvider {
  /** Reject copied handles and reauthorize local inputs before rebuilding them. */
  verifyRun(owner: object): EvaluationJudgeRunSnapshot
  /** Resolve only a real Main-owned terminal job and its frozen parser verdict. */
  verifyOutcome(owner: object, outcome: object): EvaluationJudgeOutcome
}
declare const grantBrand: unique symbol, slotBrand: unique symbol
export interface EvaluationJudgeGrant {
  readonly [grantBrand]: true
}
export interface EvaluationJudgeSlot {
  readonly [slotBrand]: true
}

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId]),
  repairCodes = new Set([
    'Q0_JUDGE_SCHEMA',
    'Q0_JUDGE_ATOM_SET',
    'Q0_JUDGE_ANSWER_QUOTE',
    'Q0_JUDGE_REFERENCE',
    'Q0_JUDGE_COMPLETENESS',
    'Q0_JUDGE_CORRECTNESS',
    'Q0_JUDGE_UNKNOWN_CORRECTNESS',
    'Q0_JUDGE_CITATIONS'
  ])
function fail(code = 'EVALUATION_JUDGE_NOT_AUTHORIZED'): never {
  throw new Error(code)
}
type Inspection = {
  snapshot: EvaluationJudgeRunSnapshot
  fingerprint: string
  roots: SourceRef[]
  epoch: number
  library: string
  destination: string
  budget: unknown
}
type GrantState = Inspection & {
  provider: EvaluationJudgeOwnerProvider
  owner: object
  expiresAt: number
  slots: Map<string, FileSlotState[]>
}
type FileSlotState = {
  grant: GrantState
  item: EvaluationJudgeCase
  input: { systemHash: string; userHash: string; plan: ContextPlanRecord }
  send?: ModelPhysicalSend
  proof?: { owner: object; fingerprint: string }
}
type ScoringSlotState = {
  scoring: EvaluationScoringLease
  scoringAttemptId: string
  answerHash: string
  system: string
  prompt: string
  responseFormat: 'json_object' | undefined
  plan: ContextPlanRecord
  roots: SourceRef[]
  epoch: number
  guard(): void
  send?: ModelPhysicalSend
}
type SlotState = FileSlotState | ScoringSlotState
const grants = new WeakMap<EvaluationJudgeGrant, GrantState>(),
  slots = new WeakMap<EvaluationJudgeSlot, SlotState>(),
  issuance = new WeakMap<object, 'pending' | 'issued'>()
function opaque<T>(): T {
  return Object.freeze(
    Object.defineProperty(Object.create(null), 'toJSON', {
      value() {
        return fail('EVALUATION_JUDGE_RECEIPT_NOT_SERIALIZABLE')
      }
    })
  ) as T
}
function file(ref: EvaluationJudgeFileRef) {
  if (!/^[a-f0-9]{64}$/.test(ref.sha256)) fail('EVALUATION_JUDGE_INPUT_CHANGED')
  const path = realpathSync(ref.path)
  if (statSync(path).size > 64 * 1024 * 1024 || payloadHash(readFileSync(path)) !== ref.sha256) fail('EVALUATION_JUDGE_INPUT_CHANGED')
  return { path, sha256: ref.sha256 }
}
function planIdentity(plan: ContextPlanRecord) {
  assertPreparedContextPlan(plan)
  if (
    plan.model !== 'deepseek-flash' ||
    plan.plan.budgetState !== 'verified' ||
    plan.pendingProviderInputCount ||
    !plan.budget.maxOutputTokens
  )
    fail('EVALUATION_JUDGE_BUDGET_UNVERIFIABLE')
  return {
    inputHash: plan.inputHash,
    // contextProfile assigns a fresh UUID per request. Bind its actual budget
    // capabilities, not an unrelated preview request's ephemeral identifier.
    model: plan.model,
    contextSource: plan.contextSource,
    contextCapacity: plan.plan.contextCapacity,
    tokenLedger: plan.plan.tokenLedger,
    capabilitySource: plan.plan.capabilitySource,
    reasoning: plan.reasoning,
    budget: plan.budget
  }
}
function outcomeIdentity(result: EvaluationJudgeOutcome) {
  return {
    caseId: result.caseId,
    inputHash: result.inputHash,
    physicalSendId: result.physicalSendId,
    finishReason: result.finishReason,
    kind: result.kind,
    errorCode: result.errorCode,
    repair: result.repair
      ? { systemHash: result.repair.systemHash, userHash: result.repair.userHash, plan: planIdentity(result.repair.plan) }
      : null
  }
}
function permissions(snapshot: Pick<EvaluationJudgeRunSnapshot, 'connection' | 'vaultId'>, roots: readonly SourceRef[]) {
  if (getSqlite() !== snapshot.connection) fail('EVALUATION_JUDGE_OWNER_CHANGED')
  const access = createKnowledgeAccess(snapshot.connection, snapshot.vaultId)
  for (const rootRef of roots) {
    const result = access.authorize({ rootRef, purpose: 'evaluation_judge', sink: { type: 'local' } })
    if (result.decision !== 'allowed' || result.sourceClass !== 'knowledge' || result.retention.class !== 'source')
      fail('EVALUATION_JUDGE_RESTRICTED')
  }
  return access.policyStamp().epoch
}
function inspect(provider: EvaluationJudgeOwnerProvider, owner: object): Inspection {
  const observed = provider.verifyRun(owner),
    snapshot: EvaluationJudgeRunSnapshot = {
      ...observed,
      planRef: { ...observed.planRef },
      dataset: { ...observed.dataset, caseIds: [...observed.dataset.caseIds] },
      cases: observed.cases.map((item) => ({ ...item })),
      sources: observed.sources.map((item) => ({ ...item, rootRef: { ...item.rootRef }, original: { ...item.original } }))
    },
    { connection, vaultId } = snapshot,
    library = assertRegisteredKnowledgeConnection(connection, vaultId)
  if (
    getSqlite() !== connection ||
    snapshot.model !== 'deepseek-flash' ||
    snapshot.effort !== 'high' ||
    !snapshot.cases.length ||
    snapshot.cases.length > 35 ||
    !snapshot.sources.length ||
    snapshot.sources.length > 18 ||
    new Set(snapshot.sources.map((source) => rootKey(source.rootRef))).size !== snapshot.sources.length ||
    new Set(snapshot.cases.map((item) => item.caseId)).size !== snapshot.cases.length ||
    new Set(snapshot.cases.map((item) => item.messageId)).size !== snapshot.cases.length ||
    new Set(snapshot.dataset.caseIds).size !== snapshot.cases.length ||
    hash([...snapshot.dataset.caseIds].sort()) !== hash(snapshot.cases.map((item) => item.caseId).sort())
  )
    fail()
  permissions(
    snapshot,
    snapshot.sources.map((source) => source.rootRef)
  )
  const roots = new Map<string, SourceRef>(),
    queue: SourceRef[] = [],
    facts: unknown[] = [],
    add = (root: SourceRef) => {
      if (root.vaultId !== vaultId || !['note', 'source'].includes(root.entityType)) fail('EVALUATION_JUDGE_RESTRICTED')
      if (!roots.has(rootKey(root))) {
        roots.set(rootKey(root), root)
        queue.push(root)
      }
    },
    addGraph = (graph: EvidenceDependencyGraph) => {
      if (
        graph.inputProtocol !== INPUT_LINEAGE_PROTOCOL ||
        graph.completeness !== 'complete' ||
        graph.dependencies.some(
          (dependency) =>
            dependency.state !== 'valid' ||
            ['web_input', 'web_metadata'].includes(dependency.parent.type) ||
            (dependency.parent.type === 'snapshot' && dependency.parent.bindingKind === 'captured_web')
        )
      )
        fail('EVALUATION_JUDGE_LINEAGE_UNVERIFIED')
      graphEvidenceRoots(graph).forEach((root) => add(root as SourceRef))
    }
  for (const source of snapshot.sources) add(source.rootRef)
  for (const item of snapshot.cases) {
    const message = chatStorage(connection).message(item.messageId),
      context = readKnowledgeContextOwner(connection, item.conversationId)
    if (
      !message ||
      message.role !== 'assistant' ||
      message.status !== 'done' ||
      message.conversationId !== item.conversationId ||
      !context ||
      context.incognito
    )
      fail('EVALUATION_JUDGE_INPUT_CHANGED')
    const graph = messageEvidenceDependencies(message.context, message.id, connection)
    if (!graph) fail('EVALUATION_JUDGE_LINEAGE_UNVERIFIED')
    addGraph(graph)
    facts.push({
      case: { ...item, plan: planIdentity(item.plan) },
      message: {
        content: message.content,
        uiText: message.uiText,
        citations: message.citations,
        context: message.context,
        conversationId: message.conversationId,
        role: message.role,
        status: message.status
      }
    })
  }
  for (let index = 0; index < queue.length; index++) {
    if (queue.length > 10_000) fail('EVALUATION_JUDGE_LINEAGE_UNVERIFIED')
    const root = queue[index]
    for (const graph of root.entityType === 'source'
      ? sourceEvidenceDependencyGraphs(connection, root.entityId)
      : noteEvidenceDependencyGraphs(connection, root.entityId))
      addGraph(graph)
  }
  const allRoots = [...roots.values()],
    epoch = permissions(snapshot, allRoots)
  if (
    [
      snapshot.ownerHash,
      snapshot.rubricHash,
      snapshot.dataset.datasetHash,
      ...snapshot.cases.flatMap((item) => [item.inputHash, item.systemHash, item.userHash])
    ].some((value) => !/^[a-f0-9]{64}$/.test(value))
  )
    fail('EVALUATION_JUDGE_INPUT_CHANGED')
  snapshot.signal.throwIfAborted()
  if (!Number.isSafeInteger(snapshot.expiresAt) || snapshot.expiresAt <= Date.now()) fail('EVALUATION_JUDGE_EXPIRED')
  for (const root of allRoots) {
    const row = readQuery(
      connection,
      root.entityType === 'source'
        ? 'SELECT title,space,asset_id,updated_at FROM sources WHERE id=?'
        : 'SELECT title,updated_at FROM notes WHERE id=?'
    ).get(root.entityId)
    facts.push({
      root,
      row,
      ...(root.entityType === 'note' ? { stateHash: payloadHash(readOpenedNoteState(connection, root.entityId)) } : {})
    })
  }
  const sourceFacts = snapshot.sources.map((source) => {
    const revision = readQuery(
        connection,
        'SELECT root_type,root_id,original_content_hash,deleted_at,availability FROM representation_revisions WHERE id=?'
      ).get(source.revisionId) as
        | { root_type: string; root_id: string; original_content_hash: string | null; deleted_at: number | null; availability: string }
        | undefined,
      original = file(source.original),
      row = readQuery(connection, 'SELECT asset_id FROM sources WHERE id=?').get(source.rootRef.entityId) as
        { asset_id: string | null } | undefined
    if (
      source.rootRef.entityType !== 'source' ||
      !revision ||
      revision.root_type !== 'source' ||
      revision.root_id !== source.rootRef.entityId ||
      revision.deleted_at !== null ||
      revision.availability !== 'available' ||
      revision.original_content_hash !== original.sha256 ||
      row?.asset_id !== original.sha256
    )
      fail('EVALUATION_JUDGE_INPUT_CHANGED')
    return { ...source, original }
  })
  const target = readQuery(
    connection,
    'SELECT kind,base_url,models,model_caps,send_effort,enabled,deleted_at FROM providers WHERE id=?'
  ).get(snapshot.providerId) as
    | {
        kind: string
        base_url: string
        models: string
        model_caps: string
        send_effort: number
        enabled: number
        deleted_at: number | null
      }
    | undefined
  if (
    !target ||
    target.kind !== 'deepseek' ||
    !target.enabled ||
    !target.send_effort ||
    target.deleted_at !== null ||
    !(JSON.parse(target.models) as string[]).includes(snapshot.model) ||
    endpointIdentity(target.base_url) !== snapshot.endpointIdentity
  )
    fail('EVALUATION_JUDGE_ENDPOINT_CHANGED')
  const rawBudget = readQuery(connection, "SELECT value FROM settings WHERE key='budget'").get() as { value: string } | undefined,
    budget = { settings: { ...DEFAULT_BUDGET, ...JSON.parse(rawBudget?.value ?? '{}') }, perRun: currentRun()?.perRun ?? null },
    frozen = {
      planRef: file(snapshot.planRef),
      dataset: { ...file(snapshot.dataset), datasetHash: snapshot.dataset.datasetHash, caseIds: snapshot.dataset.caseIds },
      ownerHash: snapshot.ownerHash,
      rubricHash: snapshot.rubricHash,
      providerId: snapshot.providerId,
      model: snapshot.model,
      effort: snapshot.effort,
      endpointIdentity: snapshot.endpointIdentity,
      target,
      sourceFacts,
      facts,
      budget,
      expiresAt: snapshot.expiresAt
    }
  if (permissions(snapshot, allRoots) !== epoch) fail('EVALUATION_JUDGE_SCOPE_CHANGED')
  return { snapshot, roots: allRoots, epoch, library, destination: target.base_url, budget, fingerprint: hash(frozen) }
}
function current(state: GrantState) {
  // Known revoked roots win over a stale plan/input/endpoint error.
  permissions(state.snapshot, state.roots)
  state.snapshot.signal.throwIfAborted()
  if (state.expiresAt <= Date.now()) fail('EVALUATION_JUDGE_EXPIRED')
  const actual = inspect(state.provider, state.owner)
  if (
    actual.snapshot.connection !== state.snapshot.connection ||
    actual.snapshot.signal !== state.snapshot.signal ||
    actual.snapshot.vaultId !== state.snapshot.vaultId ||
    actual.epoch !== state.epoch ||
    actual.fingerprint !== state.fingerprint
  )
    fail('EVALUATION_JUDGE_SCOPE_CHANGED')
}
function currentSlot(value: SlotState) {
  if ('scoring' in value) {
    const input = assertEvaluationScoringLease(value.scoring)
    if (
      input.scoringAttemptId !== value.scoringAttemptId ||
      input.answerHash !== value.answerHash ||
      !input.judgeBinding ||
      input.judgeBinding.purpose !== 'evaluation_judge'
    )
      fail('EVALUATION_JUDGE_INPUT_CHANGED')
    if (permissions(input, value.roots) !== value.epoch) fail('EVALUATION_JUDGE_SCOPE_CHANGED')
    value.guard()
    return
  }
  current(value.grant)
  if (
    value.proof &&
    hash(outcomeIdentity(value.grant.provider.verifyOutcome(value.grant.owner, value.proof.owner))) !== value.proof.fingerprint
  )
    fail('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
  if (value.send) {
    const receipt = readModelPhysicalSend(value.send)
    if (
      receipt.state === 'failed' ||
      (receipt.state === 'responded' && (receipt.httpStatus === null || receipt.httpStatus < 200 || receipt.httpStatus >= 300))
    )
      fail('EVALUATION_JUDGE_SLOT_CONSUMED')
  }
}
export function createEvaluationJudgeGrantIssuer(provider: EvaluationJudgeOwnerProvider) {
  const issuerGrants = new WeakSet<EvaluationJudgeGrant>()
  return Object.freeze({
    async confirm(owner: object): Promise<EvaluationJudgeGrant | null> {
      if (issuance.has(owner)) fail('EVALUATION_JUDGE_OWNER_CONSUMED')
      issuance.set(owner, 'pending')
      try {
        const before = inspect(provider, owner),
          expiresAt = Math.min(before.snapshot.expiresAt, Date.now() + 2 * 60 * 60_000),
          bounds = [...new Set(before.snapshot.cases.map((item) => item.plan.budget.maxOutputTokens))]
        const response = await dialog.showMessageBox({
          type: 'warning',
          title: '本轮独立评委 / Evaluation judge',
          message: `允许本轮 ${before.snapshot.cases.length} 个已保存回答发送给现有 DeepSeek Flash 独立评委？`,
          detail:
            `Library: ${before.library}\nDataset: ${before.snapshot.dataset.path}\nDataset SHA256: ${before.snapshot.dataset.sha256}\nPlan: ${before.snapshot.planRef.path}\nPlan SHA256: ${before.snapshot.planRef.sha256}\nDestination: ${before.destination}; provider ${before.snapshot.providerId}; endpoint ${before.snapshot.endpointIdentity}; deepseek-flash; high\nOutput token reservations: ${bounds.join(', ')}\nBudget: ${JSON.stringify(before.budget)}\nAt most one primary + one proven format repair per case. No HTTP retry. Expires: ${new Date(expiresAt).toISOString()}\n` +
            before.snapshot.cases.map((item) => `case=${item.caseId}; answer=${item.messageId}; input=${item.inputHash}`).join('\n') +
            '\n' +
            before.snapshot.sources
              .map(
                (source) =>
                  `source=${source.rootRef.entityId}; revision=${source.revisionId}; file=${JSON.stringify(source.original.path)}; original=${source.original.sha256}`
              )
              .join('\n'),
          buttons: ['取消 / Cancel', '允许本轮评委 / Allow this judge run'],
          defaultId: 0,
          cancelId: 0,
          noLink: true
        })
        if (response.response !== 1) return null
        permissions(before.snapshot, before.roots)
        if (expiresAt <= Date.now()) fail('EVALUATION_JUDGE_EXPIRED')
        const after = inspect(provider, owner)
        if (
          after.fingerprint !== before.fingerprint ||
          after.epoch !== before.epoch ||
          after.snapshot.connection !== before.snapshot.connection ||
          after.snapshot.signal !== before.snapshot.signal
        )
          fail('EVALUATION_JUDGE_SCOPE_CHANGED')
        const grant = opaque<EvaluationJudgeGrant>()
        grants.set(grant, { ...before, provider, owner, expiresAt, slots: new Map() })
        issuerGrants.add(grant)
        issuance.set(owner, 'issued')
        return grant
      } finally {
        if (issuance.get(owner) === 'pending') issuance.delete(owner)
      }
    },
    claim(grant: EvaluationJudgeGrant, caseId: string, inputHash: string, outcome?: object): EvaluationJudgeSlot {
      const state = grants.get(grant)
      if (!state || !issuerGrants.has(grant)) return fail()
      current(state)
      const item = state.snapshot.cases.find((item) => item.caseId === caseId)
      if (!item || item.inputHash !== inputHash) fail('EVALUATION_JUDGE_INPUT_CHANGED')
      const prior = state.slots.get(caseId) ?? []
      let input = { systemHash: item.systemHash, userHash: item.userHash, plan: item.plan }
      let proof: FileSlotState['proof']
      if (prior.length) {
        if (prior.length !== 1 || !outcome || !prior[0].send) fail('EVALUATION_JUDGE_SLOT_CONSUMED')
        const receipt = readModelPhysicalSend(prior[0].send),
          result = provider.verifyOutcome(state.owner, outcome)
        if (
          receipt.state !== 'responded' ||
          !receipt.bodyComplete ||
          receipt.httpStatus === null ||
          receipt.httpStatus < 200 ||
          receipt.httpStatus >= 300 ||
          result.physicalSendId !== prior[0].send.id ||
          result.caseId !== caseId ||
          result.inputHash !== inputHash ||
          result.kind !== 'malformed' ||
          result.finishReason !== 'stop' ||
          !result.errorCode ||
          !repairCodes.has(result.errorCode) ||
          !result.repair ||
          result.repair.systemHash !== item.systemHash ||
          hash(planIdentity(result.repair.plan).budget) !== hash(planIdentity(item.plan).budget)
        )
          fail('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
        input = { ...result.repair }
        proof = { owner: outcome, fingerprint: hash(outcomeIdentity(result)) }
      } else if (outcome) fail('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
      const slot = opaque<EvaluationJudgeSlot>(),
        value = { grant: state, item, input, ...(proof ? { proof } : {}) }
      slots.set(slot, value)
      state.slots.set(caseId, [...prior, value])
      return slot
    }
  })
}
export function evaluationJudgeSlotAllows(
  slot: EvaluationJudgeSlot | undefined,
  connection: Database.Database,
  vaultId: string,
  request: AccessRequest
): boolean {
  try {
    const value = slot && slots.get(slot)
    if (value && 'scoring' in value) {
      const input = assertEvaluationScoringLease(value.scoring),
        binding = input.judgeBinding
      if (
        !binding ||
        input.connection !== connection ||
        input.vaultId !== vaultId ||
        request.purpose !== 'evaluation_judge' ||
        request.sink.type !== 'cloud' ||
        request.sink.providerId !== binding.modelBinding.target.providerId ||
        request.sink.endpointIdentity !== binding.modelBinding.endpointIdentity ||
        !value.roots.some((root) => rootKey(root) === rootKey(request.rootRef))
      )
        return false
      currentSlot(value)
      return true
    }
    if (
      !value ||
      value.grant.snapshot.connection !== connection ||
      value.grant.snapshot.vaultId !== vaultId ||
      request.purpose !== 'evaluation_judge' ||
      request.sink.type !== 'cloud' ||
      request.sink.providerId !== value.grant.snapshot.providerId ||
      request.sink.endpointIdentity !== value.grant.snapshot.endpointIdentity ||
      !value.grant.roots.some((root) => rootKey(root) === rootKey(request.rootRef))
    )
      return false
    currentSlot(value)
    return true
  } catch {
    return false
  }
}
export function assertEvaluationJudgeRequest(
  slot: EvaluationJudgeSlot,
  request: { providerId: string; model: string; effort?: string; system: string; prompt: string; responseFormat?: 'json_object' }
): AbortSignal {
  const value = slots.get(slot)
  if (!value) fail()
  currentSlot(value)
  if ('scoring' in value) {
    const input = assertEvaluationScoringLease(value.scoring),
      target = input.judgeBinding!.modelBinding.target
    if (
      request.providerId !== target.providerId ||
      request.model !== target.model ||
      request.effort !== (target.effort ?? 'off') ||
      request.system !== value.system ||
      request.prompt !== value.prompt ||
      request.responseFormat !== value.responseFormat
    )
      fail('EVALUATION_JUDGE_INPUT_CHANGED')
    return input.signal
  }
  const actual = value.grant.snapshot
  if (
    request.providerId !== actual.providerId ||
    request.model !== actual.model ||
    request.effort !== actual.effort ||
    request.responseFormat !== undefined ||
    payloadHash(request.system) !== value.input.systemHash ||
    payloadHash(request.prompt) !== value.input.userHash
  )
    fail('EVALUATION_JUDGE_INPUT_CHANGED')
  return value.grant.snapshot.signal
}
/** Called only at the production capture's owned physical-send boundary. */
export function consumeEvaluationJudgeSend(slot: EvaluationJudgeSlot, send: ModelPhysicalSend, serializedBody: string): void {
  const value = slots.get(slot)
  if (!value) fail()
  currentSlot(value)
  if (value.send) fail('EVALUATION_JUDGE_SLOT_CONSUMED')
  if ('scoring' in value) {
    consumeScoringSend(value, send, serializedBody)
    return
  }
  if (
    readModelPhysicalSend(send).state !== 'prepared' ||
    send.bodyHash !== payloadHash(serializedBody) ||
    send.protocol !== 'openai' ||
    send.method !== 'POST'
  )
    fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  const snapshot = value.grant.snapshot,
    target = readQuery(snapshot.connection, 'SELECT base_url FROM providers WHERE id=?').get(snapshot.providerId) as { base_url: string },
    body = JSON.parse(serializedBody) as {
      model?: string
      messages?: { role: string; content: string }[]
      max_tokens?: number
      thinking?: { type: string }
      reasoning_effort?: string
      stream?: boolean
      stream_options?: unknown
    }
  const allowed = new Set(['model', 'messages', 'max_tokens', 'stream', 'stream_options', 'thinking', 'reasoning_effort'])
  if (
    send.url !== new URL(target.base_url.replace(/\/+$/, '') + '/chat/completions').href ||
    body.model !== snapshot.model ||
    Object.keys(body).some((key) => !allowed.has(key)) ||
    body.stream !== true ||
    JSON.stringify(body.stream_options) !== JSON.stringify({ include_usage: true }) ||
    !Array.isArray(body.messages) ||
    body.messages.some((message) => Object.keys(message).some((key) => !['role', 'content'].includes(key))) ||
    body.messages.length !== 2 ||
    body.messages[0].role !== 'system' ||
    body.messages[1].role !== 'user' ||
    typeof body.messages[0].content !== 'string' ||
    typeof body.messages[1].content !== 'string' ||
    payloadHash(body.messages[0].content) !== value.input.systemHash ||
    payloadHash(body.messages[1].content) !== value.input.userHash ||
    body.max_tokens !== value.input.plan.budget.maxOutputTokens ||
    body.thinking?.type !== 'enabled' ||
    Object.keys(body.thinking).some((key) => key !== 'type') ||
    body.reasoning_effort !== 'high' ||
    hash(planIdentity(send.record)) !== hash(planIdentity(value.input.plan))
  )
    fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  checkBudget()
  value.send = send
}

const scoringSlots = new WeakMap<EvaluationScoringLease, EvaluationJudgeSlot>()
/** A durable scoring claim plus the already confirmed explicit judge binding.
 * This uses the same slot registry as the native-confirmed file protocol. It
 * neither fabricates a file nor prompts again for each matrix cell. */
export function createEvaluationScoringJudgeSlot(
  lease: EvaluationScoringLease,
  input: { system: string; prompt: string; plan: ContextPlanRecord; guard(): void }
): EvaluationJudgeSlot {
  const actual = assertEvaluationScoringLease(lease),
    binding = actual.judgeBinding,
    judge = resolveIndependentJudge(actual.judgePromptHash, actual.judgeParserHash)
  if (
    scoringSlots.has(lease) ||
    actual.judgeType !== 'model' ||
    !binding ||
    binding.purpose !== 'evaluation_judge' ||
    binding.version !== 'evaluation-model-judge-v1' ||
    !actual.messageId ||
    !actual.conversationId ||
    !actual.answerHash
  )
    fail()
  if (!judge || input.system !== judge.system) fail('EVALUATION_JUDGE_INPUT_CHANGED')
  assertPreparedContextPlan(input.plan)
  if (
    input.plan.model !== binding.modelBinding.target.model ||
    input.plan.plan.budgetState !== 'verified' ||
    input.plan.pendingProviderInputCount ||
    !input.plan.budget.maxOutputTokens
  )
    fail('EVALUATION_JUDGE_BUDGET_UNVERIFIABLE')
  const roots = new Map<string, SourceRef>(),
    queue: SourceRef[] = []
  const add = (root: SourceRef) => {
    if (root.vaultId !== actual.vaultId || !['note', 'source'].includes(root.entityType)) fail('EVALUATION_JUDGE_RESTRICTED')
    if (!roots.has(rootKey(root))) {
      roots.set(rootKey(root), { ...root })
      queue.push({ ...root })
    }
  }
  const graph = (value: EvidenceDependencyGraph) => {
    if (
      value.inputProtocol !== INPUT_LINEAGE_PROTOCOL ||
      value.completeness !== 'complete' ||
      value.dependencies.some(
        (dependency) =>
          dependency.state !== 'valid' ||
          ['web_input', 'web_metadata'].includes(dependency.parent.type) ||
          (dependency.parent.type === 'snapshot' && dependency.parent.bindingKind === 'captured_web')
      )
    )
      fail('EVALUATION_JUDGE_LINEAGE_UNVERIFIED')
    graphEvidenceRoots(value).forEach((root) => add(root as SourceRef))
  }
  actual.questionDependencyRoots.forEach(add)
  const message = chatStorage(actual.connection).message(actual.messageId),
    owner = readKnowledgeContextOwner(actual.connection, actual.conversationId)
  if (
    !message ||
    message.status !== 'done' ||
    message.role !== 'assistant' ||
    message.conversationId !== actual.conversationId ||
    !owner ||
    owner.incognito ||
    payloadHash(message.content) !== actual.answerHash
  )
    fail('EVALUATION_JUDGE_INPUT_CHANGED')
  const dependencies = messageEvidenceDependencies(message.context, message.id, actual.connection)
  if (!dependencies) fail('EVALUATION_JUDGE_LINEAGE_UNVERIFIED')
  graph(dependencies)
  for (let index = 0; index < queue.length; index++) {
    if (queue.length > 10000) fail('EVALUATION_JUDGE_LINEAGE_UNVERIFIED')
    const root = queue[index]
    for (const dependency of root.entityType === 'source'
      ? sourceEvidenceDependencyGraphs(actual.connection, root.entityId)
      : noteEvidenceDependencyGraphs(actual.connection, root.entityId))
      graph(dependency)
  }
  const values = [...roots.values()],
    epoch = permissions(actual, values),
    slot = opaque<EvaluationJudgeSlot>()
  input.guard()
  const state: ScoringSlotState = {
    scoring: lease,
    scoringAttemptId: actual.scoringAttemptId,
    answerHash: actual.answerHash,
    system: input.system,
    prompt: input.prompt,
    responseFormat: judge.responseFormat,
    plan: input.plan,
    guard: input.guard,
    roots: values,
    epoch
  }
  currentSlot(state)
  slots.set(slot, state)
  scoringSlots.set(lease, slot)
  return slot
}
function consumeScoringSend(value: ScoringSlotState, send: ModelPhysicalSend, serializedBody: string) {
  const input = assertEvaluationScoringLease(value.scoring),
    binding = input.judgeBinding!.modelBinding,
    body = JSON.parse(serializedBody) as Record<string, unknown>
  assertPreparedContextPlan(send.record)
  if (
    readModelPhysicalSend(send).state !== 'prepared' ||
    send.bodyHash !== payloadHash(serializedBody) ||
    send.method !== 'POST' ||
    hash(scoringPlanIdentity(send.record)) !== hash(scoringPlanIdentity(value.plan))
  )
    fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  const target = readQuery(input.connection, 'SELECT base_url FROM providers WHERE id=?').get(binding.target.providerId) as
    { base_url: string } | undefined
  const allowed = new Set([
    'model',
    'messages',
    'system',
    'max_tokens',
    'max_completion_tokens',
    'stream',
    'stream_options',
    'thinking',
    'reasoning_effort',
    'enable_thinking',
    'thinking_budget',
    'response_format'
  ])
  const expectedFormat = value.responseFormat ? { type: value.responseFormat } : undefined
  if (
    !target ||
    body.model !== binding.target.model ||
    body.stream !== true ||
    Object.keys(body).some((name) => !allowed.has(name)) ||
    JSON.stringify(body.response_format) !== JSON.stringify(expectedFormat) ||
    (expectedFormat && (send.protocol !== 'openai' || JSON.stringify(body.thinking) !== JSON.stringify({ type: 'disabled' })))
  )
    fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  const messages = body.messages as { role?: unknown; content?: unknown }[] | undefined
  if (send.protocol === 'openai') {
    if (
      send.url !== new URL(target.base_url.replace(/\/+$/, '') + '/chat/completions').href ||
      !Array.isArray(messages) ||
      messages.length !== 2 ||
      JSON.stringify(messages) !==
        JSON.stringify([
          { role: 'system', content: value.system },
          { role: 'user', content: value.prompt }
        ]) ||
      body.system !== undefined
    )
      fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  } else if (send.protocol === 'anthropic') {
    if (
      send.url !== new URL(target.base_url.replace(/\/+$/, '') + '/messages').href ||
      JSON.stringify(body.system) !== JSON.stringify([{ type: 'text', text: value.system }]) ||
      JSON.stringify(messages) !== JSON.stringify([{ role: 'user', content: [{ type: 'text', text: value.prompt }] }])
    )
      fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  } else fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  if ((body.max_tokens ?? body.max_completion_tokens) !== value.plan.budget.maxOutputTokens) fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  reserveEvaluationScoringSend(value.scoring, send, serializedBody)
  value.send = send
}
function scoringPlanIdentity(plan: ContextPlanRecord) {
  assertPreparedContextPlan(plan)
  return {
    inputHash: plan.inputHash,
    model: plan.model,
    contextSource: plan.contextSource,
    reasoning: plan.reasoning,
    contextCapacity: plan.plan.contextCapacity,
    tokenLedger: plan.plan.tokenLedger,
    budget: plan.budget
  }
}
/** Metadata from the actual owned capture, never an ID supplied by a callback. */
export function readEvaluationJudgeSlotSend(slot: EvaluationJudgeSlot): ModelPhysicalSend | null {
  const value = slots.get(slot)
  if (!value) fail()
  currentSlot(value)
  return value.send ?? null
}
