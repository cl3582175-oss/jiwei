import { consumeChangePreview, storeChangeConfirmation } from './previewConfirm'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import {
  BudgetSchema,
  DomainIdSchema,
  EvaluationModeSchema,
  EvaluationExecutionPolicySchema,
  EvaluationAuthorizationObservationSchema,
  type EvaluationExecutionPolicy,
  EvaluationModelBindingSchema,
  EvaluationJudgeBindingSchema,
  ModelTargetSchema,
  type EvaluationJudgeBinding,
  EvaluationPlanSchema,
  ResultKindSchema,
  Sha256Schema,
  canonicalEvaluationParserBindings,
  SourceRefSchema,
  type EvaluationModelBinding,
  type EvaluationPlan
} from '@shared/ragCore'
import {
  EvaluationPreviewRequestSchema,
  EvalCaseSchema,
  GateRulesSchema,
  type EvaluationPreviewRequest
} from '@shared/knowledgeHealthSchemas'
import { canonicalGoldSourceBindings } from '@shared/ragEvidenceGold'
import { PROVIDER_PRESETS, type ProviderKind } from '@shared/ai'
import { toUsd } from '@shared/money'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { CloudEmbeddingQuoteSchema, quoteCloudEmbedding } from '../ai/cloudEmbedding'
import { readVerifiedEmbeddingSpace } from '../ai/embeddingProfile'
import { freeze } from '../ai/representationEncoding'
import { contextProfile } from '../ai/contextPlan'
import { captureEvaluationChatControl } from '../ai/evaluationChatControl'
import { enqueue, processingJobTarget, isJobExecutionActive, isJobSchedulerRunning } from '../jobs'
import type { JobHandle } from '@shared/knowledgeHealth'
import { capsFor, decryptKey, getProviderRow } from '../ai/providers'
import { resolveTargetPolicy } from '../ai/model'
import { getSettings } from '../settings'
import { checkBudget, perRunLimit } from '../agent/usage'
import { priceFor } from '../agent/pricing'
import { createKnowledgeAccess, endpointIdentity } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { jobConfigurationHash } from './jobInput'
import { readFrozenDataset, type FrozenDatasetSnapshot } from './datasets'
import {
  buildExpectedMatrix,
  readExpectedMatrix,
  readExpectedOutcomesIn,
  invalidateEvaluationResult,
  invalidateObservedEvaluationDependencies,
  type StoredEvaluationPlan
} from './evalMatrix'

import { parseEvaluationReadInput, readEvaluationIn, readEvaluationDetailIn, type EvaluationSnapshotReadRuntime } from './evaluationRead'
import { evaluationPlanHash, decodePlan, evaluationPlanSummary, evaluationMatrixSummary } from './evaluationPlanRead'
import { authorizeDatasetCaseIn, caseAtoms, caseRows, datasetVersionIn, provenanceOf } from './datasetRead'
import { datasetCollectionHash, datasetRubricHash, decodeDatasetCase } from './datasetCaseRead'
import { captureOriginal, originalRetentionBinding, sourceOriginalReadRuntime } from './sourceInput'
import { captureEvaluationScoringRetentionOwner } from './retention'
import {
  assertEvaluationJobOwnerIn,
  ExistingEvaluationScoringSchema,
  type ExistingEvaluationScoring,
  type EvaluationJobPayload
} from './evaluationJobRead'
import { chatStorage } from '../ai/chatStorage'
import { historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { readChatTrace } from './traces'
export { evaluationPlanHash, evaluationPlanSummary, evaluationMatrixSummary } from './evaluationPlanRead'

const TTL = 600000,
  hash = (value: unknown) => payloadHash(JSON.stringify(value))
const definitionMetadata = z.strictObject({
  metricVersion: z.string().min(1).max(128),
  evaluationMode: EvaluationModeSchema,
  resultKind: ResultKindSchema,
  judgePromptHash: Sha256Schema,
  judgeParserHash: Sha256Schema,
  dimension: z.string().min(1).max(128),
  unit: z.string().min(1).max(128),
  judgeType: z.enum(['human', 'deterministic', 'model']),
  perCellBudget: BudgetSchema,
  generationBudget: BudgetSchema.optional(),
  judgeTarget: ModelTargetSchema.optional()
})
/** Per-cell budgets are simultaneous upper bounds, including explicit USD caps.
 * maxTokens covers all physical requests in the cell, not each request again. */
export type EvaluationDefinition = z.infer<typeof definitionMetadata> & { evaluate: (input: unknown) => unknown | Promise<unknown> }
const definitions = new Map<string, Readonly<EvaluationDefinition>>()
const definitionKey = (value: Pick<EvaluationDefinition, 'evaluationMode' | 'resultKind' | 'metricVersion'>) =>
  JSON.stringify([value.evaluationMode, value.resultKind, value.metricVersion])

/** Main startup/runner registration only. Renderer requests cannot register a
 * scorer or provide an implementation. T064 does not invoke it or create any
 * execution result; the real T067/T068 owner must supply its actual evaluator. */
export function registerEvaluationDefinition(value: EvaluationDefinition): () => void {
  const { evaluate, ...raw } = value,
    metadata = definitionMetadata.parse(raw)
  if (typeof evaluate !== 'function') throw new Error('EVALUATION_SCORER_UNCONFIGURED')
  const key = definitionKey(metadata)
  if (definitions.has(key)) throw new Error('EVALUATION_DEFINITION_ALREADY_REGISTERED')
  const registered = freeze({ ...metadata, evaluate })
  definitions.set(key, registered)
  return () => {
    if (definitions.get(key) === registered) definitions.delete(key)
  }
}
function definitionFor(
  request: Pick<EvaluationPreviewRequest, 'evaluationMode' | 'resultKind' | 'metricVersion' | 'judgePromptHash' | 'judgeParserHash'>
) {
  const value = definitions.get(definitionKey(request))
  if (!value || value.judgePromptHash !== request.judgePromptHash || value.judgeParserHash !== request.judgeParserHash)
    throw new Error('EVALUATION_SCORER_UNCONFIGURED')
  return value
}
const connections = new WeakMap<Database.Database, string>()
function connectionId(db: Database.Database): string {
  let id = connections.get(db)
  if (!id) {
    id = uuidv7()
    connections.set(db, id)
  }
  return id
}
function namespace(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  return assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function actorId(value: string) {
  return z
    .string()
    .min(1)
    .max(128)
    .refine((value) => value.trim().length > 0)
    .parse(value)
}

type ProposedPlan = Omit<EvaluationPlan, 'frozenAt'>

export const evaluationGenerationBudget = (definition: Readonly<EvaluationDefinition>) =>
  definition.generationBudget ?? definition.perCellBudget
function resolveEvaluationModelBinding(
  opened: OpenedRepresentationVault,
  target: EvaluationModelBinding['target'],
  id: string,
  budget: z.infer<typeof BudgetSchema>,
  cellCount: number,
  checkAvailable: boolean,
  requireSelected: boolean
): EvaluationModelBinding {
  if (budget.maxModelCalls < 1 || budget.maxTokens < 1 || budget.currency !== 'USD') throw new Error('EVALUATION_MODEL_BUDGET_UNPROVEN')
  const db = opened.connection,
    provider = getProviderRow(target.providerId, db),
    kind = provider.kind as ProviderKind,
    settings = getSettings(db),
    selected = settings.ai.chat
  if (
    !PROVIDER_PRESETS[kind] ||
    !provider.enabled ||
    (requireSelected && (selected?.providerId !== target.providerId || selected.model !== target.model))
  )
    throw new Error('MODEL_TARGET_UNAUTHORIZED')
  if (PROVIDER_PRESETS[kind].needsKey && !decryptKey(provider)) throw new Error('MODEL_CREDENTIAL_UNAVAILABLE')
  if (resolveTargetPolicy(provider, target).effectiveEffort !== target.effort) throw new Error('MODEL_EFFORT_CONFLICT')
  const capabilities = capsFor(target.providerId, target.model),
    profile = contextProfile({ kind, baseUrl: provider.baseUrl, model: target.model, caps: capabilities }),
    endpoint = endpointIdentity(provider.baseUrl),
    price = priceFor(target.providerId, target.model)
  // Native input counting performs its own network request before generation.
  // Until that distinct transport owns a durable reservation it is unconfigured,
  // never an unmetered zero-call preflight under the generation receipt.
  if (profile.providerInputCount) throw new Error('EVALUATION_COUNT_BUDGET_UNPROVEN')
  if (
    !profile.context ||
    (!profile.calibrationHash && !profile.providerInputCount) ||
    !price ||
    ![price.price.input, price.price.output, price.price.cachedInput ?? price.price.input].every(
      (value) => Number.isFinite(value) && value >= 0
    )
  )
    throw new Error('MODEL_BUDGET_UNKNOWN')
  const tokenCost = toUsd(
    (Math.max(price.price.input, price.price.output, price.price.cachedInput ?? price.price.input) * budget.maxTokens * cellCount) /
      1000000,
    price.price.currency,
    settings.money
  )
  if (tokenCost === null || !Number.isFinite(tokenCost)) throw new Error('MODEL_BUDGET_UNKNOWN')
  // Resolve the real price first: a declared cap cannot prove an unknown cost.
  // Tokens and USD are independent ceilings, never additive spending allowances.
  const maxCost = Math.min(tokenCost, budget.maxCost * cellCount)
  // Existing UI helpers use a display fallback for unknown currencies. Formal
  // admission needs an actual conversion for every configured spending limit.
  if (
    [settings.budget.perRun, settings.budget.daily, settings.budget.monthly].some(
      (value) => value !== null && toUsd(value, settings.budget.currency ?? 'USD', settings.money) === null
    )
  )
    throw new Error('MODEL_BUDGET_UNKNOWN')
  if (checkAvailable) checkBudget()
  return EvaluationModelBindingSchema.parse({
    id,
    target,
    providerKind: kind,
    endpointIdentity: endpoint,
    profile,
    capabilities,
    maxCost,
    currency: 'USD',
    configurationHash: hash({
      target,
      kind,
      endpoint,
      profile,
      capabilities,
      price,
      enabled: provider.enabled,
      sendEffort: provider.sendEffort,
      updatedAt: provider.updatedAt
    })
  })
}

function modelBinding(
  opened: OpenedRepresentationVault,
  request: EvaluationPreviewRequest,
  id: string | null,
  definition: Readonly<EvaluationDefinition>,
  cellCount: number,
  checkAvailable: boolean
): EvaluationModelBinding | null {
  const budget = evaluationGenerationBudget(definition)
  if (request.evaluationMode !== 'answer') {
    const localRetrievalBudget =
      request.evaluationMode === 'retrieval' &&
      request.resultKind === 'retrieval_only' &&
      definition.judgeType === 'deterministic' &&
      !!definition.generationBudget &&
      budget.currency === 'USD' &&
      budget.maxCost === 0
    if (request.modelTarget || (!localRetrievalBudget && (budget.maxModelCalls || budget.maxTokens || budget.maxCost)))
      throw new Error('EVALUATION_MODEL_BUDGET_UNPROVEN')
    return null
  }
  if (!request.modelTarget || !id) throw new Error('EVALUATION_MODEL_BUDGET_UNPROVEN')
  return resolveEvaluationModelBinding(opened, request.modelTarget, id, budget, cellCount, checkAvailable, true)
}
function judgeBinding(
  opened: OpenedRepresentationVault,
  definition: Readonly<EvaluationDefinition>,
  id: string | null,
  cellCount: number,
  checkAvailable: boolean
): EvaluationJudgeBinding | null {
  if (definition.judgeType !== 'model') {
    if (definition.judgeTarget) throw new Error('EVALUATION_JUDGE_UNCONFIGURED')
    return null
  }
  if (!definition.judgeTarget || !definition.generationBudget || definition.evaluationMode !== 'answer')
    throw new Error('EVALUATION_JUDGE_UNCONFIGURED')
  const modelBinding = resolveEvaluationModelBinding(
      opened,
      definition.judgeTarget,
      id ?? uuidv7(),
      definition.perCellBudget,
      cellCount,
      checkAvailable,
      false
    ),
    perCellBudget = { ...definition.perCellBudget, maxCost: modelBinding.maxCost / cellCount },
    budget = {
      ...perCellBudget,
      maxTokens: perCellBudget.maxTokens * cellCount,
      maxModelCalls: perCellBudget.maxModelCalls * cellCount,
      maxDurationMs: perCellBudget.maxDurationMs * cellCount,
      maxCost: modelBinding.maxCost
    }
  return EvaluationJudgeBindingSchema.parse({
    version: 'evaluation-model-judge-v1',
    purpose: 'evaluation_judge',
    modelBinding,
    perCellBudget,
    budget
  })
}

/** Main metadata capture for an actually registered configured judge. This
 * reuses the plan resolver and grants neither a scoring lease nor cloud use. */
export function captureRegisteredEvaluationJudge(
  opened: OpenedRepresentationVault,
  request: Pick<EvaluationPreviewRequest, 'evaluationMode' | 'resultKind' | 'metricVersion' | 'judgePromptHash' | 'judgeParserHash'>
) {
  namespace(opened)
  const definition = definitionFor(request),
    id = uuidv7(),
    binding = judgeBinding(opened, definition, id, 1, true)
  if (!binding) throw new Error('EVALUATION_JUDGE_UNCONFIGURED')
  return Object.freeze({
    binding: freeze(binding),
    assertCurrent() {
      namespace(opened)
      if (
        definitionFor(request) !== definition ||
        JSON.stringify(judgeBinding(opened, definition, id, 1, true)) !== JSON.stringify(binding)
      )
        throw new Error('EVALUATION_CONTROL_CHANGED')
    }
  })
}

type EvaluationDatasetMetadata = Pick<FrozenDatasetSnapshot, 'versionHash' | 'caseIds'> & {
  cases: readonly { caseId: string; mustPass: boolean }[]
}
function gatePolicy(db: Database.Database, id: string, dataset: EvaluationDatasetMetadata, definition: Readonly<EvaluationDefinition>) {
  const row = db.prepare('SELECT * FROM quality_gate_policies WHERE id=?').get(id) as
    | {
        id: string
        policy_version: string
        mandatory_checks: string
        must_pass_case_rules: string
        scenario_thresholds: string
        sample_rules: string
        created_at: number
      }
    | undefined
  if (!row) throw new Error('EVALUATION_GATE_UNCONFIGURED')
  try {
    z.string().min(1).parse(row.policy_version)
    const rules = GateRulesSchema.parse({
      mandatoryChecks: JSON.parse(row.mandatory_checks),
      mustPassCaseRules: JSON.parse(row.must_pass_case_rules),
      scenarioThresholds: JSON.parse(row.scenario_thresholds)
    })
    JSON.parse(row.sample_rules)
    if (
      rules.mustPassCaseRules.some((rule) => !dataset.caseIds.includes(rule.caseId) || rule.metric !== definition.dimension) ||
      dataset.cases.some((value) => value.mustPass && !rules.mustPassCaseRules.some((rule) => rule.caseId === value.caseId)) ||
      rules.scenarioThresholds.some(
        (rule) =>
          rule.metric !== definition.dimension || rule.definitionVersion !== definition.metricVersion || rule.unit !== definition.unit
      )
    )
      throw new Error('INVALID')
    return { row, hash: hash(row) }
  } catch {
    throw new Error('EVALUATION_GATE_UNCONFIGURED')
  }
}

/** Resolve actual immutable manifest/profile owners. No request-supplied hash
 * or profile UUID is accepted as proof of the owning representation. */
function metadata(
  opened: OpenedRepresentationVault,
  actor: string,
  request: EvaluationPreviewRequest,
  dataset: EvaluationDatasetMetadata,
  rubricHash: string,
  bindingId: string | null,
  cellCount: number,
  checkAvailable = true,
  executionPolicy: EvaluationExecutionPolicy | null = null,
  judgeBindingId: string | null = null
) {
  const db = opened.connection,
    main = namespace(opened),
    policyEpoch = createKnowledgeAccess(db, opened.vaultId).policyStamp().epoch,
    definition = definitionFor(request),
    gate = gatePolicy(db, request.gatePolicyVersion, dataset, definition),
    store = new RepresentationStore(opened),
    configurations = [...request.configurations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    manifests = configurations.map((configuration) => {
      if (configuration.manifestId !== (configuration.role === 'baseline' ? request.baseManifestId : request.candidateManifestId))
        throw new Error('EVALUATION_MANIFEST_CONFLICT')
      const manifest = store.getManifest({ vaultId: opened.vaultId, id: configuration.manifestId }),
        row = db.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(configuration.manifestId) as
          { strategy_hash: string } | undefined,
        revisions = db
          .prepare(
            `SELECT m.root_type,m.root_id,m.revision_id,r.parser_profile_id,p.profile_hash
            FROM index_manifest_entries m JOIN representation_revisions r ON r.id=m.revision_id
            LEFT JOIN parser_profiles p ON p.id=r.parser_profile_id WHERE m.manifest_id=? ORDER BY m.root_type,m.root_id`
          )
          .all(configuration.manifestId) as {
          root_type: string
          root_id: string
          revision_id: string
          parser_profile_id: string | null
          profile_hash: string | null
        }[]
      if (
        !row ||
        row.strategy_hash !== configuration.strategyHash ||
        !['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured', 'active', 'superseded'].includes(manifest.state)
      )
        throw new Error('EVALUATION_MANIFEST_CONFLICT')
      if (
        !revisions.length ||
        revisions.length !== manifest.roots.length ||
        revisions.some(
          (value) => !DomainIdSchema.safeParse(value.parser_profile_id).success || !Sha256Schema.safeParse(value.profile_hash).success
        )
      )
        throw new Error('EVALUATION_PARSER_PROFILE_UNPROVEN')
      const parserBindings = canonicalEvaluationParserBindings(
          revisions.map((value) => ({
            rootRef: SourceRefSchema.parse({ vaultId: opened.vaultId, entityType: value.root_type, entityId: value.root_id }),
            revisionId: value.revision_id,
            parserProfileId: value.parser_profile_id!
          }))
        ),
        profiles = new Set(parserBindings.map((value) => value.parserProfileId)),
        parserProfileId = profiles.size === 1 ? parserBindings[0].parserProfileId : null
      if (configuration.parserProfileId !== null && configuration.parserProfileId !== parserProfileId)
        throw new Error('EVALUATION_PARSER_PROFILE_UNPROVEN')
      if (configuration.parserBindings.length && JSON.stringify(configuration.parserBindings) !== JSON.stringify(parserBindings))
        throw new Error('EVALUATION_PARSER_BINDINGS_CONFLICT')
      let cloudEmbeddingQuote: ReturnType<typeof quoteCloudEmbedding> | undefined
      if (manifest.embeddingProfileId) {
        const embedding = db.prepare('SELECT profile FROM embedding_profiles WHERE id=?').get(manifest.embeddingProfileId) as
          { profile: string } | undefined
        const mode = embedding ? JSON.parse(embedding.profile).model?.mode : null
        if (mode !== 'local') {
          if (mode !== 'remote' || !['retrieval', 'answer'].includes(request.evaluationMode) || !manifest.compatibilityEpoch)
            throw new Error('EVALUATION_RETRIEVAL_BUDGET_UNPROVEN')
          cloudEmbeddingQuote = quoteCloudEmbedding(
            db,
            readVerifiedEmbeddingSpace(db, manifest.embeddingProfileId, manifest.compatibilityEpoch)
          )
        }
      }
      return {
        configurationId: configuration.id,
        manifestId: configuration.manifestId,
        memberHash: manifest.memberHash,
        strategyHash: row.strategy_hash,
        parserProfileId,
        parserBindings,
        parserHashes: parserBindings.map((binding) => ({
          parserProfileId: binding.parserProfileId,
          profileHash: revisions.find((value) => value.revision_id === binding.revisionId)!.profile_hash
        })),
        lexicalBinding: manifest.lexicalBinding,
        vectorBinding: manifest.vectorBinding,
        embeddingProfileId: manifest.embeddingProfileId,
        compatibilityEpoch: manifest.compatibilityEpoch,
        ...(cloudEmbeddingQuote && { cloudEmbeddingQuote })
      }
    })
  if (
    !configurations.some((value) => value.role === 'baseline') ||
    (request.baseManifestId !== request.candidateManifestId && !configurations.some((value) => value.role === 'candidate'))
  )
    throw new Error('EVALUATION_CONFIGURATION_INCOMPLETE')
  const model = modelBinding(opened, request, bindingId, definition, cellCount, checkAvailable),
    judge = judgeBinding(opened, definition, judgeBindingId, cellCount, checkAvailable),
    generationBudget = evaluationGenerationBudget(definition),
    cloudEmbeddingQuotes = new Map(
      manifests.flatMap(({ configurationId, cloudEmbeddingQuote }) =>
        cloudEmbeddingQuote ? [[configurationId, cloudEmbeddingQuote] as const] : []
      )
    ),
    cellsPerConfiguration = cellCount / configurations.length,
    cloudCost = [...cloudEmbeddingQuotes.values()].reduce(
      (sum, quote) =>
        sum +
        cellsPerConfiguration *
          ((Math.min(generationBudget.maxTokens, generationBudget.maxModelCalls * quote.maxInputTokens) * quote.inputUsdPerMillion) /
            1_000_000 +
            generationBudget.maxModelCalls * (quote.tokenizerRequestUsd ?? 0)),
      0
    ),
    minimum = {
      maxTokens: generationBudget.maxTokens * cellCount + (judge?.budget.maxTokens ?? 0),
      maxModelCalls: generationBudget.maxModelCalls * cellCount + (judge?.budget.maxModelCalls ?? 0),
      maxDurationMs: generationBudget.maxDurationMs * cellCount + (judge?.budget.maxDurationMs ?? 0),
      maxCost: (model?.maxCost ?? generationBudget.maxCost * cellCount) + (judge?.budget.maxCost ?? 0) + cloudCost
    },
    settings = getSettings(db),
    limit = perRunLimit()
  if (cloudEmbeddingQuotes.size) {
    if (
      [settings.budget.perRun, settings.budget.daily, settings.budget.monthly].some(
        (value) => value !== null && toUsd(value, settings.budget.currency ?? 'USD', settings.money) === null
      )
    )
      throw new Error('EVALUATION_RETRIEVAL_BUDGET_UNPROVEN')
    if (checkAvailable) checkBudget()
  }
  if (
    request.budget.currency !== 'USD' ||
    definition.perCellBudget.currency !== 'USD' ||
    request.budget.maxDurationMs < 1 ||
    Object.values(minimum).some((value) => !Number.isFinite(value)) ||
    request.budget.maxTokens < minimum.maxTokens ||
    request.budget.maxModelCalls < minimum.maxModelCalls ||
    request.budget.maxDurationMs < minimum.maxDurationMs ||
    request.budget.maxCost < minimum.maxCost ||
    ((model || cloudEmbeddingQuotes.size) && limit !== null && request.budget.maxCost > limit)
  )
    throw new Error('EVALUATION_BUDGET_EXCEEDED')
  const { evaluate: _evaluate, ...definitionSnapshot } = definition,
    controlHash = hash({
      encoding: 'evaluation-control-v1',
      evaluationMode: request.evaluationMode,
      resultKind: request.resultKind,
      datasetHash: dataset.versionHash,
      rubricHash,
      definition: definitionSnapshot,
      gateHash: gate.hash,
      manifests,
      model,
      ...(judge ? { judgeBinding: judge } : {}),
      budget: request.budget,
      settingsHash: jobConfigurationHash(db),
      money: settings.money,
      budgetPolicy: settings.budget,
      ...(executionPolicy ? { executionPolicy } : { policyEpoch })
    }),
    permissionHash = hash({ main, vaultId: opened.vaultId, actor, connectionId: connectionId(db), policyEpoch })
  return {
    namespace: main,
    controlHash,
    permissionHash,
    model,
    judge,
    definition,
    cloudEmbeddingQuotes,
    cloudCost,
    configurations: configurations.map((value, index) => ({
      ...value,
      parserProfileId: manifests[index].parserProfileId,
      parserBindings: manifests[index].parserBindings,
      controlHash,
      modelProfileId: model?.id ?? null
    }))
  }
}

async function prepare(
  opened: OpenedRepresentationVault,
  actor: string,
  request: EvaluationPreviewRequest,
  planId = uuidv7(),
  bindingId: string | null = request.evaluationMode === 'answer' ? uuidv7() : null,
  executionPolicy: EvaluationExecutionPolicy | null = null,
  judgeBindingId: string | null = null
) {
  namespace(opened)
  actorId(actor)
  const control = executionPolicy ? captureEvaluationChatControl({ referenceTime: executionPolicy.referenceTime }) : null
  if (control && JSON.stringify(control.descriptor) !== JSON.stringify(executionPolicy)) throw new Error('EVALUATION_CONTROL_CHANGED')
  const dataset = await readFrozenDataset(opened, { versionId: request.datasetVersionId })
  if (!dataset.rubricHash || dataset.cases.some((value) => !value.data || !value.caseHash))
    throw new Error('EVALUATION_DATASET_UNAVAILABLE')
  const matrix = buildExpectedMatrix({
      planId,
      caseIds: [...dataset.caseIds],
      configurationIds: request.configurations.map((value) => value.id),
      repetitions: request.repetitions
    }),
    resolved = metadata(
      opened,
      actor,
      request,
      dataset,
      dataset.rubricHash,
      bindingId,
      matrix.cells.length,
      true,
      executionPolicy,
      judgeBindingId
    ),
    fields: Omit<EvaluationPlan, 'planHash' | 'frozenAt'> = {
      id: planId,
      datasetVersionId: dataset.versionId,
      evaluationMode: request.evaluationMode,
      resultKind: request.resultKind,
      datasetHash: dataset.versionHash,
      rubricHash: dataset.rubricHash,
      executionPolicy,
      judgeBinding: resolved.judge,
      configurations: resolved.configurations,
      caseIds: matrix.caseIds,
      repetitions: matrix.repetitions,
      modelProfileId: resolved.model?.id ?? null,
      modelBinding: resolved.model,
      metricVersion: request.metricVersion,
      gatePolicyVersion: request.gatePolicyVersion,
      controlHash: resolved.controlHash,
      judgePromptHash: request.judgePromptHash,
      judgeParserHash: request.judgeParserHash,
      budget: request.budget,
      matrixHash: matrix.matrixHash,
      resultSelection: 'first_valid_completion'
    },
    plan: ProposedPlan = { ...fields, planHash: evaluationPlanHash(fields) }
  const assertCurrent = () => {
    control?.assertCurrent()
    dataset.assertCurrent()
    const current = metadata(
      opened,
      actor,
      request,
      dataset,
      plan.rubricHash,
      bindingId,
      matrix.cells.length,
      true,
      executionPolicy,
      resolved.judge?.modelBinding.id ?? null
    )
    if (
      current.controlHash !== resolved.controlHash ||
      current.permissionHash !== resolved.permissionHash ||
      current.namespace !== resolved.namespace
    )
      throw new Error('EVALUATION_PREVIEW_STALE')
  }
  assertCurrent()
  return { dataset, matrix, plan, resolved, assertCurrent }
}

const frozenPreview = z.strictObject({
  encoding: z.literal('evaluation-preview-v1'),
  frozenPlan: z.boolean().default(false),
  vaultId: z.string().min(1),
  actor: z.string().min(1).max(128),
  connectionId: DomainIdSchema,
  namespace: z.string().min(1),
  request: EvaluationPreviewRequestSchema,
  planId: DomainIdSchema,
  bindingId: DomainIdSchema.nullable(),
  executionPolicy: EvaluationExecutionPolicySchema.nullable().default(null),
  judgeBinding: EvaluationJudgeBindingSchema.nullable().default(null),
  cloudEmbeddingQuotes: z.record(DomainIdSchema, CloudEmbeddingQuoteSchema).optional(),
  scoring: ExistingEvaluationScoringSchema.nullable().default(null),
  planHash: Sha256Schema,
  matrixHash: Sha256Schema,
  controlHash: Sha256Schema,
  permissionHash: Sha256Schema
})
const previewScope = (id: string) => ({
  ownerType: 'artifact' as const,
  ownerId: `change_preview:${id}` as const,
  lifecycle: 'evaluation-preview-v1'
})
type PreviewRow = {
  id: string
  action: string
  payload_scope_key: string | null
  impact_payload_id: string | null
  content_hash: string
  permission_hash: string
  config_hash: string
  availability: string
  expires_at: number
  consumed_at: number | null
}
export async function previewEvaluation(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown,
  options: { executionPolicy?: EvaluationExecutionPolicy; frozenPlan?: EvaluationPlan; scoring?: ExistingEvaluationScoring } = {}
) {
  const request = EvaluationPreviewRequestSchema.parse(raw),
    prepared =
      options.scoring && options.frozenPlan
        ? await captureExistingEvaluationScoringPlan(opened, actor, options.frozenPlan.id, options.scoring)
        : await prepare(
            opened,
            actor,
            request,
            options.frozenPlan?.id,
            options.frozenPlan?.modelProfileId,
            options.executionPolicy ?? null,
            options.frozenPlan?.judgeBinding?.modelBinding.id ?? null
          ),
    now = Date.now(),
    id = uuidv7(),
    record = frozenPreview.parse({
      encoding: 'evaluation-preview-v1',
      frozenPlan: !!options.frozenPlan,
      vaultId: opened.vaultId,
      actor,
      connectionId: connectionId(opened.connection),
      namespace: prepared.resolved.namespace,
      request,
      planId: prepared.plan.id,
      bindingId: prepared.plan.modelProfileId,
      executionPolicy: prepared.plan.executionPolicy,
      judgeBinding: prepared.plan.judgeBinding,
      ...(prepared.resolved.cloudEmbeddingQuotes.size && {
        cloudEmbeddingQuotes: Object.fromEntries(prepared.resolved.cloudEmbeddingQuotes)
      }),
      scoring: 'scoring' in prepared ? prepared.scoring : null,
      planHash: prepared.plan.planHash,
      matrixHash: prepared.matrix.matrixHash,
      controlHash: prepared.plan.controlHash,
      permissionHash: prepared.resolved.permissionHash
    }),
    bytes = Buffer.from(JSON.stringify(record)),
    contentHash = payloadHash(bytes)
  if (options.frozenPlan && prepared.plan.planHash !== options.frozenPlan.planHash) throw new Error('EVALUATION_CONTROL_CHANGED')
  opened.connection.transaction(() => {
    prepared.assertCurrent()
    const payload = putDerivedPayload(opened.connection, previewScope(id), bytes, now)
    opened.connection
      .prepare(
        `INSERT INTO change_previews(id,action,base_manifest_id,content_hash,permission_hash,config_hash,payload_scope_key,impact_payload_id,availability,expires_at,created_at)
      VALUES(?,'evaluate',?,?,?,?,?,?,'available',?,?)`
      )
      .run(
        id,
        request.baseManifestId,
        contentHash,
        record.permissionHash,
        record.scoring?.controlHash ?? record.controlHash,
        payloadScopeKey(previewScope(id)),
        payload,
        now + TTL,
        now
      )
  })()
  return freeze({
    previewToken: id,
    expiresAt: now + TTL,
    vaultId: opened.vaultId,
    plan: prepared.plan,
    matrix: prepared.matrix,
    state: 'ready' as const,
    execution: 'not_started' as const,
    cloudEmbeddingCostUpperBoundUsd: prepared.resolved.cloudCost,
    sendsQueriesToCloudEmbedding: prepared.resolved.cloudEmbeddingQuotes.size > 0,
    actualCost: { state: 'unknown' as const, reasonCode: 'EVALUATION_NOT_EXECUTED' }
  })
}

function receipt(db: Database.Database, row: StoredEvaluationPlan) {
  const matrix = readExpectedMatrix(db, row.id).matrix
  return freeze({
    type: 'frozen_evaluation_plan' as const,
    planId: row.id,
    planHash: row.plan_hash,
    matrixHash: row.matrix_hash,
    frozenAt: row.frozen_at!,
    matrix
  })
}
/** This returns an actual plan receipt, never a fabricated JobHandle. Public
 * confirmWork(evaluate) remains owned by T067's real queue integration. */
export async function freezeEvaluationPlan(opened: OpenedRepresentationVault, actor: string, raw: unknown) {
  return confirmEvaluationPlan(opened, actor, raw)
}
async function confirmEvaluationPlan(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown,
  work?: { effects: (() => void)[]; handle?: JobHandle }
) {
  const input = z
    .strictObject({ previewToken: DomainIdSchema, idempotencyKey: z.string().min(16).max(128), confirmed: z.literal(true) })
    .parse(raw)
  namespace(opened)
  actorId(actor)
  const db = opened.connection
  const confirmedWork = () => {
    if (!work) return null
    const saved = db
      .prepare(
        `SELECT c.preview_id,c.receipt,c.job_id,j.status,j.kind,r.eval_plan_id FROM knowledge_work_confirmations c
      JOIN jobs j ON j.id=c.job_id LEFT JOIN eval_runs r ON r.job_id=j.id WHERE c.actor=? AND c.idempotency_key=?`
      )
      .get(actor, input.idempotencyKey) as
      | { preview_id: string; job_id: string; receipt: string; status: JobHandle['status']; kind: string; eval_plan_id: string | null }
      | undefined
    if (!saved) return null
    if (saved.kind !== 'knowledge.evaluate' || saved.preview_id !== input.previewToken || !saved.eval_plan_id)
      throw new Error('EVALUATION_IDEMPOTENCY_CONFLICT')
    const plan = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(saved.eval_plan_id) as StoredEvaluationPlan | undefined
    if (!plan || plan.frozen_at === null || plan.confirmation_actor !== actor) throw new Error('EVALUATION_EXECUTION_UNCONFIRMED')
    work.handle = { ...JSON.parse(saved.receipt), status: readEvaluationJob(opened, actor, { jobId: saved.job_id }).status }
    return receipt(db, plan)
  }
  const savedWork = confirmedWork()
  if (savedWork) return savedWork
  const prior = db
    .prepare('SELECT * FROM eval_plans WHERE confirmation_actor=? AND confirmation_key=?')
    .get(actor, input.idempotencyKey) as StoredEvaluationPlan | undefined
  if (prior) {
    if (prior.confirmation_preview_id !== input.previewToken || prior.frozen_at === null) throw new Error('EVALUATION_IDEMPOTENCY_CONFLICT')
    if (work) {
      const confirmed = db
        .prepare('SELECT job_id,receipt FROM knowledge_work_confirmations WHERE preview_id=? AND actor=? AND idempotency_key=?')
        .get(input.previewToken, actor, input.idempotencyKey) as { job_id: string; receipt: string } | undefined
      if (!confirmed) throw new Error('EVALUATION_IDEMPOTENCY_CONFLICT')
      const job = db.prepare('SELECT status FROM jobs WHERE id=?').get(confirmed.job_id) as { status: string } | undefined
      if (!job) throw new Error('EVALUATION_EXECUTION_UNCONFIRMED')
      work.handle = { ...JSON.parse(confirmed.receipt), status: readEvaluationJob(opened, actor, { jobId: confirmed.job_id }).status }
    }
    return receipt(db, prior)
  }
  const row = db.prepare('SELECT * FROM change_previews WHERE id=?').get(input.previewToken) as PreviewRow | undefined
  if (
    !row ||
    row.action !== 'evaluate' ||
    row.availability !== 'available' ||
    !row.impact_payload_id ||
    row.payload_scope_key !== payloadScopeKey(previewScope(input.previewToken))
  )
    throw new Error('EVALUATION_PREVIEW_UNAVAILABLE')
  if (row.consumed_at !== null) throw new Error('EVALUATION_PREVIEW_ALREADY_CONFIRMED')
  if (row.expires_at <= Date.now()) throw new Error('EVALUATION_PREVIEW_EXPIRED')
  const bytes = readDerivedPayload(db, row.impact_payload_id, previewScope(input.previewToken))
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('EVALUATION_PREVIEW_UNAVAILABLE')
  const captured = frozenPreview.parse(JSON.parse(bytes.toString('utf8')))
  if (
    captured.vaultId !== opened.vaultId ||
    captured.actor !== actor ||
    captured.namespace !== namespace(opened) ||
    captured.connectionId !== connectionId(db)
  )
    throw new Error('EVALUATION_PREVIEW_STALE')
  const current = captured.scoring
    ? await captureExistingEvaluationScoringPlan(opened, actor, captured.planId)
    : await prepare(
        opened,
        actor,
        captured.request,
        captured.planId,
        captured.bindingId,
        captured.executionPolicy,
        captured.judgeBinding?.modelBinding.id ?? null
      )
  if (
    current.plan.planHash !== captured.planHash ||
    current.matrix.matrixHash !== captured.matrixHash ||
    current.plan.controlHash !== captured.controlHash ||
    JSON.stringify(Object.fromEntries(current.resolved.cloudEmbeddingQuotes)) !== JSON.stringify(captured.cloudEmbeddingQuotes ?? {}) ||
    current.resolved.permissionHash !== captured.permissionHash ||
    row.config_hash !== (captured.scoring?.controlHash ?? captured.controlHash) ||
    JSON.stringify('scoring' in current ? current.scoring : null) !== JSON.stringify(captured.scoring) ||
    row.permission_hash !== captured.permissionHash
  )
    throw new Error('EVALUATION_PREVIEW_STALE')
  return db.transaction(() => {
    const savedWork = confirmedWork()
    if (savedWork) return savedWork
    const concurrent = db
      .prepare('SELECT * FROM eval_plans WHERE confirmation_actor=? AND confirmation_key=?')
      .get(actor, input.idempotencyKey) as StoredEvaluationPlan | undefined
    if (concurrent) {
      if (concurrent.confirmation_preview_id !== input.previewToken || concurrent.frozen_at === null)
        throw new Error('EVALUATION_IDEMPOTENCY_CONFLICT')
      if (work) {
        const saved = db
          .prepare(
            'SELECT c.receipt,c.job_id,j.status FROM knowledge_work_confirmations c JOIN jobs j ON j.id=c.job_id WHERE c.preview_id=? AND c.actor=? AND c.idempotency_key=?'
          )
          .get(input.previewToken, actor, input.idempotencyKey) as
          { receipt: string; job_id: string; status: JobHandle['status'] } | undefined
        if (!saved) throw new Error('EVALUATION_IDEMPOTENCY_CONFLICT')
        work.handle = { ...JSON.parse(saved.receipt), status: readEvaluationJob(opened, actor, { jobId: saved.job_id }).status }
      }
      return receipt(db, concurrent)
    }
    current.assertCurrent()
    const now = Date.now(),
      fresh = db
        .prepare('SELECT consumed_at,expires_at,availability,content_hash FROM change_previews WHERE id=?')
        .get(input.previewToken) as PreviewRow | undefined
    if (
      !fresh ||
      fresh.consumed_at !== null ||
      fresh.expires_at <= now ||
      fresh.availability !== 'available' ||
      fresh.content_hash !== row.content_hash
    )
      throw new Error('EVALUATION_PREVIEW_STALE')
    const existing = captured.frozenPlan
      ? (db.prepare('SELECT * FROM eval_plans WHERE id=?').get(captured.planId) as StoredEvaluationPlan | undefined)
      : undefined
    if (
      captured.frozenPlan &&
      (!work ||
        !existing ||
        existing.plan_hash !== captured.planHash ||
        existing.confirmation_actor !== actor ||
        existing.frozen_at === null)
    )
      throw new Error('EVALUATION_EXECUTION_UNCONFIRMED')
    const plan = EvaluationPlanSchema.parse({ ...current.plan, frozenAt: existing?.frozen_at ?? now })
    consumeChangePreview(db, 'evaluate', input.previewToken, now, 'EVALUATION_PREVIEW_STALE')
    if (!captured.frozenPlan) {
      const value = {
        id: plan.id,
        dataset_version_id: plan.datasetVersionId,
        configurations: JSON.stringify(plan.configurations),
        baseline_manifest_id: captured.request.baseManifestId,
        candidate_manifest_id: captured.request.candidateManifestId,
        model_hash: plan.modelBinding ? hash(plan.modelBinding) : null,
        strategy_hash: hash(plan.configurations.map((value) => value.strategyHash)),
        control_hash: plan.controlHash,
        repetitions: plan.repetitions,
        budget: JSON.stringify(plan.budget),
        matrix_hash: plan.matrixHash,
        result_selection_policy: JSON.stringify({ selection: plan.resultSelection }),
        frozen_at: null,
        created_at: now,
        model_profile_id: plan.modelProfileId,
        metric_version: plan.metricVersion,
        gate_policy_id: plan.gatePolicyVersion,
        judge_prompt_hash: plan.judgePromptHash,
        judge_parser_hash: plan.judgeParserHash,
        plan_hash: plan.planHash,
        evaluation_mode: plan.evaluationMode,
        result_kind: plan.resultKind,
        dataset_hash: plan.datasetHash,
        rubric_hash: plan.rubricHash,
        model_binding: plan.modelBinding ? JSON.stringify(plan.modelBinding) : null,
        execution_policy: plan.executionPolicy ? JSON.stringify(plan.executionPolicy) : null,
        judge_binding: plan.judgeBinding ? JSON.stringify(plan.judgeBinding) : null,
        confirmation_actor: actor,
        confirmation_key: input.idempotencyKey,
        confirmation_preview_id: input.previewToken,
        confirmation_request_hash: row.content_hash
      }
      db.prepare(
        `INSERT INTO eval_plans(${Object.keys(value).join(',')}) VALUES(${Object.keys(value)
          .map(() => '?')
          .join(',')})`
      ).run(...Object.values(value))
      const cases = new Map(current.dataset.cases.map((value) => [value.caseId, value]))
      for (const cell of current.matrix.cells) {
        const value = cases.get(cell.caseId)!
        if (!value.data) throw new Error('EVALUATION_DATASET_UNAVAILABLE')
        db.prepare(
          'INSERT INTO eval_expected_matrix(id,plan_id,dataset_version_id,case_id,configuration_id,repetition,source_bindings,created_at) VALUES(?,?,?,?,?,?,?,?)'
        ).run(
          uuidv7(),
          plan.id,
          plan.datasetVersionId,
          cell.caseId,
          cell.configurationId,
          cell.repetition,
          JSON.stringify(canonicalGoldSourceBindings(value.data.expectedEvidence)),
          now
        )
      }
      db.prepare('UPDATE eval_plans SET frozen_at=? WHERE id=?').run(now, plan.id)
    }
    if (work) {
      if (!plan.executionPolicy) throw new Error('EVALUATION_EXECUTION_POLICY_REQUIRED')
      const runId = uuidv7(),
        jobId = enqueue(
          'knowledge.evaluate',
          {
            version: 'knowledge-evaluation-job-v1',
            vaultId: opened.vaultId,
            actor,
            previewId: input.previewToken,
            evalPlanId: plan.id,
            evalRunId: runId,
            ...(captured.scoring ? { scoring: captured.scoring } : {})
          },
          { afterCommit: (effect) => work.effects.push(effect) }
        ),
        targets = [
          ...new Map(
            plan.configurations.flatMap((configuration) =>
              configuration.parserBindings.map((binding) => [JSON.stringify(binding.rootRef), binding.rootRef] as const)
            )
          ).values()
        ],
        handle: JobHandle & { evalPlanId: string; evalRunId: string } = {
          vaultId: opened.vaultId,
          jobId,
          status: 'queued',
          actualTargets: targets,
          unprocessed: [],
          evalPlanId: plan.id,
          evalRunId: runId
        }
      db.prepare(
        `INSERT INTO eval_runs(id,eval_plan_id,parser_version,metric_version,status,budget,result_kind,control_hash,rubric_hash,job_id,
        generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd,judge_reserved_calls,judge_reserved_tokens,judge_reserved_usd,created_at,updated_at)
        VALUES(?,?,?,?,'queued',?,?,?,?,?,0,0,0,0,0,0,?,?)`
      ).run(
        runId,
        plan.id,
        hash(plan.configurations.map((configuration) => configuration.parserBindings)),
        plan.metricVersion,
        JSON.stringify(plan.budget),
        plan.resultKind,
        plan.controlHash,
        plan.rubricHash,
        jobId,
        now,
        now
      )
      storeChangeConfirmation(db, {
        recordType: 'work_confirmation',
        id: uuidv7(),
        previewId: input.previewToken,
        actor,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        jobId,
        requestHash: row.content_hash,
        receipt: JSON.stringify(handle)
      })
      work.handle = handle
    }
    return receipt(db, db.prepare('SELECT * FROM eval_plans WHERE id=?').get(plan.id) as StoredEvaluationPlan)
  })()
}

/** A confirmed real preview freezes the matrix and owns one actual queue job,
 * run and receipt in the same transaction. No task can be observed half-owned. */
export async function confirmEvaluationWork(
  opened: OpenedRepresentationVault,
  actor: string,
  input: { previewToken: string; idempotencyKey: string }
): Promise<JobHandle> {
  const work: { effects: (() => void)[]; handle?: JobHandle } = { effects: [] }
  await confirmEvaluationPlan(opened, actor, { ...input, confirmed: true }, work)
  if (!work.handle) throw new Error('EVALUATION_EXECUTION_UNCONFIRMED')
  for (const effect of work.effects) effect()
  return work.handle
}

/** Classification only: a renderer flag cannot claim that a failed
 * confirmation was score-only. The public in-flight owner authenticates this
 * preview before proving that its confirmation did not commit. */
export function isExistingScoringConfirmationPreview(opened: OpenedRepresentationVault, actor: string, previewId: string): boolean {
  try {
    const main = namespace(opened),
      row = opened.connection.prepare('SELECT * FROM change_previews WHERE id=?').get(previewId) as PreviewRow | undefined
    if (!row || row.action !== 'evaluate' || !row.impact_payload_id || row.payload_scope_key !== payloadScopeKey(previewScope(previewId)))
      return false
    const bytes = readDerivedPayload(opened.connection, row.impact_payload_id, previewScope(previewId))
    if (!bytes) return false
    try {
      if (payloadHash(bytes) !== row.content_hash) return false
      const record = frozenPreview.parse(JSON.parse(bytes.toString('utf8')))
      return (
        record.actor === actor &&
        record.vaultId === opened.vaultId &&
        record.namespace === main &&
        record.frozenPlan &&
        record.scoring?.mode === 'score_existing'
      )
    } finally {
      bytes.fill(0)
    }
  } catch {
    return false
  }
}

/** Main runner input, reconstituted from the immutable plan and canonical
 * dataset owner. This is deliberately not a queue/send capability. */
export async function captureEvaluationExecutionPlan(opened: OpenedRepresentationVault, actor: string, planId: string) {
  namespace(opened)
  actorId(actor)
  const { restoreEvaluationDefinitions } = await import('./evaluationDefinitions')
  restoreEvaluationDefinitions(opened)
  const frozen = readExpectedMatrix(opened.connection, planId),
    plan = decodePlan(frozen.plan, frozen.matrix.caseIds)
  if (!plan.executionPolicy || frozen.plan.confirmation_actor !== actor) throw new Error('EVALUATION_EXECUTION_UNCONFIRMED')
  const control = captureEvaluationChatControl({ referenceTime: plan.executionPolicy.referenceTime })
  if (JSON.stringify(control.descriptor) !== JSON.stringify(plan.executionPolicy)) throw new Error('EVALUATION_CONTROL_CHANGED')
  const dataset = await readFrozenDataset(opened, { versionId: plan.datasetVersionId })
  if (
    dataset.versionHash !== plan.datasetHash ||
    dataset.rubricHash !== plan.rubricHash ||
    JSON.stringify(dataset.caseIds) !== JSON.stringify(plan.caseIds) ||
    dataset.cases.some((value) => value.availability !== 'available' || !value.data || !value.caseHash)
  )
    throw new Error('EVALUATION_DATASET_UNAVAILABLE')
  const request = EvaluationPreviewRequestSchema.parse({
    type: 'preview',
    datasetVersionId: plan.datasetVersionId,
    baseManifestId: frozen.plan.baseline_manifest_id,
    candidateManifestId: frozen.plan.candidate_manifest_id,
    configurations: plan.configurations.map((value) => ({ ...value, modelProfileId: null })),
    modelProfileId: null,
    modelTarget: plan.modelBinding?.target ?? null,
    evaluationMode: plan.evaluationMode,
    resultKind: plan.resultKind,
    judgePromptHash: plan.judgePromptHash,
    judgeParserHash: plan.judgeParserHash,
    metricVersion: plan.metricVersion,
    gatePolicyVersion: plan.gatePolicyVersion,
    repetitions: plan.repetitions,
    budget: plan.budget
  })
  // Replaying the frozen configuration also serves scoring and publication.
  // Check spending availability at preview/confirmation and before physical sends.
  const assertConfigurationCurrent = () => {
    namespace(opened)
    control.assertCurrent()
    const current = metadata(
      opened,
      actor,
      request,
      dataset,
      plan.rubricHash,
      plan.modelProfileId,
      frozen.matrix.cells.length,
      false,
      plan.executionPolicy,
      plan.judgeBinding?.modelBinding.id ?? null
    )
    if (current.controlHash !== plan.controlHash) throw new Error('EVALUATION_CONTROL_CHANGED')
    return current.cloudEmbeddingQuotes
  }
  dataset.assertCurrent()
  const cloudEmbeddingQuotes = assertConfigurationCurrent()
  const definition = definitionFor(plan)
  return {
    plan,
    request,
    dataset,
    matrix: frozen.matrix,
    cells: frozen.cells,
    definition,
    assertConfigurationCurrent,
    assertStreamConfigurationCurrent() {
      control.assertStreamCurrent()
      if (definitionFor(plan) !== definition) throw new Error('EVALUATION_CONTROL_CHANGED')
    },
    cloudEmbeddingQuotes,
    scoring: null,
    budget: plan.budget
  }
}

/** Historical generation remains bound to its original control. A separate
 * current build receipt can admit judging only after every frozen cell has a
 * genuine first-completed execution. Neither this capture nor its serialized
 * receipt is a queue or generation capability. */
export async function captureExistingEvaluationScoringPlan(
  opened: OpenedRepresentationVault,
  actor: string,
  planId: string,
  expected?: ExistingEvaluationScoring
) {
  namespace(opened)
  actorId(actor)
  const { restoreEvaluationDefinitions } = await import('./evaluationDefinitions')
  restoreEvaluationDefinitions(opened)
  const db = opened.connection,
    frozen = readExpectedMatrix(db, planId),
    plan = decodePlan(frozen.plan, frozen.matrix.caseIds),
    definition = definitionFor(plan)
  if (!plan.executionPolicy || frozen.plan.confirmation_actor !== actor || plan.evaluationMode !== 'answer')
    throw new Error('EVALUATION_EXECUTION_UNCONFIRMED')
  const currentBuild = captureEvaluationChatControl({ referenceTime: plan.executionPolicy.referenceTime }),
    dataset = await readFrozenDataset(opened, { versionId: plan.datasetVersionId })
  if (
    dataset.versionHash !== plan.datasetHash ||
    dataset.rubricHash !== plan.rubricHash ||
    JSON.stringify(dataset.caseIds) !== JSON.stringify(plan.caseIds) ||
    dataset.cases.some((value) => value.availability !== 'available' || !value.data || !value.caseHash)
  )
    throw new Error('EVALUATION_DATASET_UNAVAILABLE')
  const request = EvaluationPreviewRequestSchema.parse({
      type: 'preview',
      datasetVersionId: plan.datasetVersionId,
      baseManifestId: frozen.plan.baseline_manifest_id,
      candidateManifestId: frozen.plan.candidate_manifest_id,
      configurations: plan.configurations.map((value) => ({ ...value, modelProfileId: null })),
      modelProfileId: null,
      modelTarget: plan.modelBinding?.target ?? null,
      evaluationMode: plan.evaluationMode,
      resultKind: plan.resultKind,
      judgePromptHash: plan.judgePromptHash,
      judgeParserHash: plan.judgeParserHash,
      metricVersion: plan.metricVersion,
      gatePolicyVersion: plan.gatePolicyVersion,
      repetitions: plan.repetitions,
      budget: plan.budget
    }),
    resolve = () =>
      metadata(
        opened,
        actor,
        request,
        dataset,
        plan.rubricHash,
        plan.modelProfileId,
        frozen.cells.length,
        true,
        plan.executionPolicy,
        plan.judgeBinding?.modelBinding.id ?? null
      ),
    resolved = resolve(),
    runtime = sourceOriginalReadRuntime(opened),
    roots = new Map<string, ReturnType<typeof SourceRefSchema.parse>>()
  for (const item of dataset.cases) {
    for (const root of item.data?.scope ?? []) roots.set(JSON.stringify(root), root)
    for (const atom of item.data?.expectedEvidence ?? []) roots.set(JSON.stringify(atom.rootRef), atom.rootRef)
  }
  const readExecutions = () =>
      frozen.cells.map((cell) => {
        const e = db
          .prepare(
            `SELECT e.*,r.job_id execution_job_id FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id
      WHERE e.matrix_cell_id=? AND r.eval_plan_id=? AND e.status='complete'
      ORDER BY e.rowid,e.id LIMIT 1`
          )
          .get(cell.id, plan.id) as
          | {
              id: string
              run_id: string
              execution_job_id: string | null
              authorization_observation: string | null
              message_id: string | null
              answer_hash: string | null
              trace_refs: string
            }
          | undefined
        if (!e?.execution_job_id || !e.message_id || !e.answer_hash) throw new Error('EVALUATION_EXISTING_EXECUTIONS_UNAVAILABLE')
        // Revoking the first completed owner cannot silently select a later
        // answer for this cell. Its original sample remains the fixed binding.
        if ((db.prepare('SELECT status FROM eval_runs WHERE id=?').get(e.run_id) as { status: string }).status === 'invalidated')
          throw new Error('EVALUATION_EXISTING_EXECUTIONS_UNAVAILABLE')
        const job = assertEvaluationJobOwnerIn(runtime, e.execution_job_id),
          observation = EvaluationAuthorizationObservationSchema.parse(JSON.parse(e.authorization_observation ?? 'null')),
          item = dataset.cases.find((value) => value.caseId === cell.case_id)
        if (
          job.actor !== actor ||
          job.evalPlanId !== plan.id ||
          job.evalRunId !== e.run_id ||
          job.scoring ||
          !item?.data ||
          cell.source_bindings !== JSON.stringify(canonicalGoldSourceBindings(item.data.expectedEvidence)) ||
          observation.executionAttemptId !== e.id ||
          observation.runId !== e.run_id ||
          observation.planId !== plan.id ||
          observation.matrixCellId !== cell.id ||
          observation.controlHash !== plan.controlHash ||
          observation.sourceBindingsHash !== payloadHash(cell.source_bindings)
        )
          throw new Error('EVALUATION_EXECUTION_UNAVAILABLE')
        const m = db
          .prepare(`SELECT m.*,c.deleted_at,c.incognito FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?`)
          .get(e.message_id) as
          | {
              role: string
              status: string
              deleted_at: number | null
              incognito: number
              content: string
              context: string | null
              conversation_id: string
            }
          | undefined
        if (
          !m ||
          m.role !== 'assistant' ||
          m.status !== 'done' ||
          m.deleted_at !== null ||
          m.incognito ||
          payloadHash(m.content) !== e.answer_hash ||
          !historyEvidenceDependenciesReadable(m.context, m.conversation_id, db)
        )
          throw new Error('EVALUATION_ANSWER_CHANGED')
        const traceRefs = z.array(DomainIdSchema).min(1).max(100).parse(JSON.parse(e.trace_refs)),
          traces = traceRefs.map((id) => readChatTrace(db, opened.vaultId, id))
        for (const trace of traces) {
          if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('EVALUATION_TRACE_UNAVAILABLE')
          for (const entry of trace.payload.retention.roots) roots.set(JSON.stringify(entry.rootRef), entry.rootRef)
        }
        return { matrixCellId: cell.id, executionAttemptId: e.id, executionHash: hash(e), messageHash: hash(m), traceHash: hash(traces) }
      }),
    executions = readExecutions(),
    pending = executions
      .filter((value) => {
        const result = db
          .prepare(
            `SELECT v.id,EXISTS(SELECT 1 FROM eval_case_results a WHERE a.attribution_of=v.id) invalidated
        FROM eval_case_results v WHERE v.execution_attempt_id=? AND v.dimension=? AND v.attribution_of IS NULL AND v.status='complete'
        ORDER BY v.completion_sequence LIMIT 1`
          )
          .get(value.executionAttemptId, definition.dimension) as { id: string; invalidated: number } | undefined
        if (result?.invalidated) throw new Error('EVALUATION_SAMPLE_INVALIDATED')
        return !result
      })
      .map((value) => value.executionAttemptId),
    pendingExecutionIds = expected?.pendingExecutionIds ?? pending
  if (!pendingExecutionIds.length) throw new Error('EVALUATION_NO_UNSCORED_EXECUTIONS')
  if (
    new Set(pendingExecutionIds).size !== pendingExecutionIds.length ||
    pendingExecutionIds.some((id) => !executions.some((value) => value.executionAttemptId === id))
  )
    throw new Error('EVALUATION_SCORING_INPUT_CHANGED')
  const originals: Awaited<ReturnType<typeof captureOriginal>>[] = []
  for (const root of roots.values()) originals.push(await captureOriginal(opened, root))
  const perCell = plan.judgeBinding?.perCellBudget ?? definition.perCellBudget,
    n = pendingExecutionIds.length,
    budget = BudgetSchema.parse({
      maxTokens: perCell.maxTokens * n,
      maxModelCalls: perCell.maxModelCalls * n,
      maxDurationMs: perCell.maxDurationMs * n,
      maxCost: perCell.maxCost * n,
      currency: perCell.currency
    }),
    fields = {
      mode: 'score_existing' as const,
      pipelineHash: currentBuild.descriptor.pipelineHash,
      inputEnvironmentHash: currentBuild.descriptor.inputEnvironmentHash,
      executions,
      originalBindingsHash: hash(originals.map((value) => originalRetentionBinding(opened, value.proof))),
      pendingExecutionIds,
      budget
    },
    scoring = ExistingEvaluationScoringSchema.parse({
      ...fields,
      controlHash: hash({
        encoding: 'evaluation-existing-scoring-v1',
        planHash: plan.planHash,
        generationControlHash: plan.controlHash,
        ...fields
      })
    }),
    planFingerprint = hash(frozen.plan),
    assertConfigurationCurrent = () => {
      namespace(opened)
      currentBuild.assertCurrent()
      dataset.assertCurrent()
      const current = readExpectedMatrix(db, plan.id)
      decodePlan(current.plan, current.matrix.caseIds)
      if (
        hash(current.plan) !== planFingerprint ||
        resolve().controlHash !== plan.controlHash ||
        JSON.stringify(readExecutions()) !== JSON.stringify(executions)
      )
        throw new Error('EVALUATION_SCORING_INPUT_CHANGED')
      for (const original of originals) original.assertCurrent()
      const access = createKnowledgeAccess(db, opened.vaultId)
      for (const rootRef of roots.values())
        for (const purpose of ['evaluation_judge', 'persistence'] as const)
          if (access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: null }).decision !== 'allowed')
            throw new Error('EVALUATION_SOURCE_UNAUTHORIZED')
    }
  if (resolved.controlHash !== plan.controlHash || (expected && JSON.stringify(scoring) !== JSON.stringify(expected)))
    throw new Error('EVALUATION_SCORING_INPUT_CHANGED')
  assertConfigurationCurrent()
  return {
    plan,
    request,
    dataset,
    matrix: frozen.matrix,
    cells: frozen.cells,
    definition,
    resolved,
    scoring,
    budget,
    assertConfigurationCurrent,
    assertCurrent: assertConfigurationCurrent
  }
}

/** The authenticated durable payload selects a purpose; callers cannot weaken
 * generation admission by asking its capture to ignore a changed build. */
export async function captureEvaluationJobPlan(opened: OpenedRepresentationVault, payload: EvaluationJobPayload) {
  return payload.scoring
    ? captureExistingEvaluationScoringPlan(opened, payload.actor, payload.evalPlanId, payload.scoring)
    : captureEvaluationExecutionPlan(opened, payload.actor, payload.evalPlanId)
}

function assertEvaluationSnapshotControl(
  opened: OpenedRepresentationVault,
  plan: EvaluationPlan,
  storedPlan: StoredEvaluationPlan,
  cellCount: number,
  dataset: EvaluationDatasetMetadata
) {
  const request = EvaluationPreviewRequestSchema.parse({
    type: 'preview',
    datasetVersionId: plan.datasetVersionId,
    baseManifestId: storedPlan.baseline_manifest_id,
    candidateManifestId: storedPlan.candidate_manifest_id,
    configurations: plan.configurations.map((value) => ({ ...value, modelProfileId: null })),
    modelProfileId: null,
    modelTarget: plan.modelBinding?.target ?? null,
    evaluationMode: plan.evaluationMode,
    resultKind: plan.resultKind,
    judgePromptHash: plan.judgePromptHash,
    judgeParserHash: plan.judgeParserHash,
    metricVersion: plan.metricVersion,
    gatePolicyVersion: plan.gatePolicyVersion,
    repetitions: plan.repetitions,
    budget: plan.budget
  })
  const current = metadata(
    opened,
    storedPlan.confirmation_actor ?? 'legacy-engineering',
    request,
    dataset,
    plan.rubricHash,
    plan.modelProfileId,
    cellCount,
    false,
    plan.executionPolicy,
    plan.judgeBinding?.modelBinding.id ?? null
  )
  if (current.controlHash !== plan.controlHash) throw new Error('EVALUATION_CONTROL_CHANGED')
}

/** Synchronous metadata/body revalidation only. The selected scoring owners
 * separately prove the previously byte-verified originals are still current. */
function retainedDatasetBasis(opened: OpenedRepresentationVault, plan: EvaluationPlan) {
  const runtime = sourceOriginalReadRuntime(opened),
    version = datasetVersionIn(runtime, plan.datasetVersionId),
    rows = caseRows(opened.connection, version.id)
  if (
    version.state !== 'frozen' ||
    version.frozen_at === null ||
    provenanceOf(version) !== 'human_confirmed' ||
    version.collection_hash !== plan.datasetHash ||
    JSON.stringify(rows.map((row) => row.id)) !== JSON.stringify(plan.caseIds)
  )
    throw new Error('EVALUATION_DATASET_UNAVAILABLE')
  const decoded = rows.map((row) => {
    const atoms = caseAtoms(opened.connection, row)
    authorizeDatasetCaseIn(runtime, row, atoms)
    return decodeDatasetCase(opened.connection, opened.vaultId, row, atoms)
  })
  const confirmation = decoded[0]?.confirmation ?? null
  if (
    decoded.some((value) => JSON.stringify(value.confirmation) !== JSON.stringify(confirmation)) ||
    datasetCollectionHash(
      decoded.map((value) => value.value),
      confirmation
    ) !== plan.datasetHash
  )
    throw new Error('EVALUATION_DATASET_BINDING_INVALID')
  const cases = decoded.map(({ value }) => {
    const { requiresEvidence: _requiresEvidence, pendingEvidence: _pendingEvidence, ...formal } = value
    return { caseId: value.id, mustPass: value.mustPass, data: EvalCaseSchema.parse(formal) }
  })
  if (datasetRubricHash(cases) !== plan.rubricHash) throw new Error('EVALUATION_DATASET_BINDING_INVALID')
  return { versionHash: version.collection_hash, caseIds: rows.map((row) => row.id), cases }
}

/** A completed plan survives an independent chat settlement only through its
 * actual first-valid results and current durable owners. This cannot revive an
 * invalidated run/result or grant a queue, score, publication or model send. */
export function retainedEvaluationRuns(opened: OpenedRepresentationVault): readonly string[] {
  namespace(opened)
  const db = opened.connection,
    epoch = createKnowledgeAccess(db, opened.vaultId).policyStamp().epoch,
    plans = db.prepare("SELECT DISTINCT eval_plan_id FROM eval_runs WHERE status='complete' ORDER BY eval_plan_id").all() as {
      eval_plan_id: string
    }[],
    captured: { ids: string[]; assertCurrent(): void }[] = []
  for (const { eval_plan_id: planId } of plans) {
    try {
      const frozen = readExpectedMatrix(db, planId),
        plan = decodePlan(frozen.plan, frozen.matrix.caseIds),
        definition = definitionFor(plan)
      if (!plan.executionPolicy) throw new Error('EVALUATION_CONTROL_UNAVAILABLE')
      const control = captureEvaluationChatControl({ referenceTime: plan.executionPolicy.referenceTime })
      if (JSON.stringify(control.descriptor) !== JSON.stringify(plan.executionPolicy)) throw new Error('EVALUATION_CONTROL_CHANGED')
      const readBasis = () => {
        const dataset = retainedDatasetBasis(opened, plan),
          cases = new Map(dataset.cases.map((value) => [value.caseId, value]))
        assertEvaluationSnapshotControl(opened, plan, frozen.plan, frozen.cells.length, dataset)
        for (const cell of frozen.cells) {
          const item = cases.get(cell.case_id)!
          if (JSON.stringify(canonicalGoldSourceBindings(item.data.expectedEvidence)) !== cell.source_bindings)
            throw new Error('EVALUATION_SOURCE_BINDINGS_INVALID')
        }
        return readExpectedOutcomesIn(db, planId, {
          dimension: definition.dimension,
          currentCases: new Map(dataset.cases.map((value) => [value.caseId, { availability: 'available' as const, reasonCode: null }]))
        }).outcomes
      }
      const outcomes = readBasis()
      if (!outcomes || outcomes.length !== frozen.cells.length) throw new Error('EVALUATION_RESULT_UNAVAILABLE')
      const ids = new Set(
        (db.prepare("SELECT id FROM eval_runs WHERE eval_plan_id=? AND status='complete'").all(planId) as { id: string }[]).map(
          (value) => value.id
        )
      )
      const owners = outcomes.map((value, index) => {
        if (value.resultId === null || value.status !== 'complete' || !value.scoringAttemptId)
          throw new Error('EVALUATION_RESULT_UNAVAILABLE')
        const owner = captureEvaluationScoringRetentionOwner(db, opened.vaultId, value.scoringAttemptId),
          retained = owner.retention
        if (
          retained.planId !== planId ||
          retained.matrixCellId !== frozen.cells[index].id ||
          retained.executionRunId !== value.runId ||
          retained.executionAttemptId !== value.executionAttemptId ||
          JSON.stringify(retained.traceRefs) !== JSON.stringify(value.traceRefs)
        )
          throw new Error('EVALUATION_RESULT_PROVENANCE_INVALID')
        ids.add(retained.executionRunId)
        ids.add(retained.ownerRunId)
        const assertCurrent = () => {
          owner.assertCurrent()
          if (retained.messageId) {
            const message = chatStorage(db).message(retained.messageId)
            if (!message || !historyEvidenceDependenciesReadable(message.context, message.conversationId, db))
              throw new Error('EVALUATION_ANSWER_CHANGED')
          }
          for (const id of retained.traceRefs) {
            const trace = readChatTrace(db, opened.vaultId, id)
            if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('EVALUATION_TRACE_UNAVAILABLE')
          }
        }
        assertCurrent()
        return { assertCurrent }
      })
      const readRuns = () =>
        [...ids].sort().map((id) => {
          const row = db.prepare('SELECT r.*,j.status job_status FROM eval_runs r JOIN jobs j ON j.id=r.job_id WHERE r.id=?').get(id) as
            { job_id: string; eval_plan_id: string; status: string; job_status: string } | undefined
          if (!row || !['complete', 'partial'].includes(row.status) || row.job_status !== 'done' || row.eval_plan_id !== planId)
            throw new Error('EVALUATION_RUN_UNOWNED')
          const owner = assertEvaluationJobOwnerIn(sourceOriginalReadRuntime(opened), row.job_id)
          if (owner.evalRunId !== id || owner.evalPlanId !== planId || owner.actor !== frozen.plan.confirmation_actor)
            throw new Error('EVALUATION_RUN_UNOWNED')
          return row
        })
      const runsHash = hash(readRuns()),
        outcomesHash = hash(outcomes)
      captured.push({
        ids: [...ids],
        assertCurrent() {
          namespace(opened)
          if (createKnowledgeAccess(db, opened.vaultId).policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
          control.assertCurrent()
          if (hash(readExpectedMatrix(db, planId)) !== hash(frozen)) throw new Error('STALE_INPUT')
          if (hash(readBasis()) !== outcomesHash || hash(readRuns()) !== runsHash) throw new Error('STALE_INPUT')
          owners.forEach((owner) => owner.assertCurrent())
        }
      })
    } catch {
      // Unproven or terminal history retains the lifecycle's conservative
      // invalidation. A nominal complete flag never supplies missing owners.
    }
  }
  // No async work or cached allow flag can cross the caller's UPDATE boundary.
  return [
    ...new Set(
      captured.flatMap((owner) => {
        try {
          owner.assertCurrent()
          return owner.ids
        } catch {
          return []
        }
      })
    )
  ]
}

function evaluationReadRuntime(opened: OpenedRepresentationVault, actor = 'legacy-engineering'): EvaluationSnapshotReadRuntime {
  return {
    ...opened,
    actor,
    assertNamespace: () => namespace(opened),
    createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId),
    definitionFor,
    observeDependencies: (planId, states) => invalidateObservedEvaluationDependencies(opened.connection, planId, states),
    invalidate: (id, reason, now) => invalidateEvaluationResult(opened.connection, id, reason, now),
    validateControl({ plan, storedPlan, matrix, dataset }) {
      assertEvaluationSnapshotControl(opened, plan, storedPlan, matrix.cells.length, dataset)
    }
  }
}
export async function readEvaluation(opened: OpenedRepresentationVault, raw: unknown) {
  const input = parseEvaluationReadInput(raw)
  namespace(opened)
  const { restoreEvaluationDefinitions } = await import('./evaluationDefinitions')
  restoreEvaluationDefinitions(opened)
  const { enforceEvaluationScoringRetention } = await import('./retention')
  enforceEvaluationScoringRetention(opened.connection, opened.vaultId)
  return readEvaluationIn(evaluationReadRuntime(opened), input)
}
export async function previewEvaluationWork(
  opened: OpenedRepresentationVault,
  actor: string,
  request: Extract<import('@shared/knowledgeHealth').WorkRequest, { type: 'evaluate' }>
): Promise<import('@shared/knowledgeHealth').WorkPreview> {
  const frozen =
      request.plan.type === 'score_existing'
        ? await captureExistingEvaluationScoringPlan(opened, actor, request.plan.evalPlanId)
        : request.plan.type === 'frozen'
          ? await captureEvaluationExecutionPlan(opened, actor, request.plan.evalPlanId)
          : null,
    resolvedRequest = request.plan.type === 'preview' ? request.plan : frozen!.request
  if (resolvedRequest.evaluationMode === 'parse' || resolvedRequest.resultKind === 'fixed_evidence_answer')
    throw new Error('EVALUATION_MODE_UNCONFIGURED')
  const preview = await previewEvaluation(opened, actor, resolvedRequest, {
      executionPolicy: frozen?.plan.executionPolicy ?? captureEvaluationChatControl().descriptor,
      frozenPlan: frozen?.plan,
      scoring: frozen?.scoring ?? undefined
    }),
    row = opened.connection.prepare('SELECT * FROM change_previews WHERE id=?').get(preview.previewToken) as PreviewRow,
    targets = [
      ...new Map(
        preview.plan.configurations.flatMap((configuration) =>
          configuration.parserBindings.map((binding) => [JSON.stringify(binding.rootRef), binding.rootRef] as const)
        )
      ).values()
    ],
    access = createKnowledgeAccess(opened.connection, opened.vaultId),
    authorizations = targets.map((rootRef) =>
      access.authorize({
        rootRef,
        conversationId: null,
        purpose: request.plan.type === 'score_existing' ? 'evaluation_judge' : preview.plan.modelBinding ? 'generation' : 'local_preview',
        // A quote observes local input authority. Its confirmed scoring owner
        // separately issues the slot required for each actual cloud judge send.
        sink:
          request.plan.type !== 'score_existing' && preview.plan.modelBinding
            ? {
                type: 'cloud',
                providerId: preview.plan.modelBinding.target.providerId,
                endpointIdentity: preview.plan.modelBinding.endpointIdentity
              }
            : { type: 'local' }
      })
    )
  if (authorizations.some((authorization) => authorization.decision !== 'allowed')) throw new Error('EVALUATION_SOURCE_UNAUTHORIZED')
  return freeze({
    previewToken: preview.previewToken,
    expiresAt: preview.expiresAt,
    vaultId: opened.vaultId,
    scopeHash: hash({ datasetHash: preview.plan.datasetHash, targets }),
    baseManifestId: resolvedRequest.baseManifestId,
    permissionHash: row.permission_hash,
    configurationHash: row.config_hash,
    work:
      request.plan.type !== 'preview'
        ? request
        : {
            ...request,
            plan: {
              ...resolvedRequest,
              configurations: resolvedRequest.configurations.map((configuration) => ({ ...configuration, parserBindings: [] }))
            }
          },
    actualTargets: targets,
    ...(frozen?.scoring ? { budgetScope: 'evaluation_judge' as const } : {}),
    requiredCapabilities: [],
    unprocessed: [],
    authorizations,
    cost: {
      state: 'known',
      value: frozen?.scoring
        ? frozen.budget.maxCost
        : (preview.plan.modelBinding?.maxCost ?? 0) +
          (preview.plan.judgeBinding?.budget.maxCost ?? 0) +
          preview.cloudEmbeddingCostUpperBoundUsd,
      unit: 'USD'
    },
    budget: frozen?.scoring ? frozen.budget : preview.plan.budget,
    budgetState: 'within',
    evaluation: {
      plan: evaluationPlanSummary({ ...preview.plan, frozenAt: frozen?.plan.frozenAt }),
      planHash: preview.plan.planHash,
      matrixHash: preview.matrix.matrixHash,
      matrix: evaluationMatrixSummary(preview.matrix),
      ...(preview.sendsQueriesToCloudEmbedding && { sendsQueriesToCloudEmbedding: true as const }),
      ...(frozen?.scoring
        ? {
            scoring: {
              mode: 'score_existing' as const,
              generationPipelineHash: frozen.plan.executionPolicy!.pipelineHash,
              scoringPipelineHash: frozen.scoring.pipelineHash,
              existingExecutionN: frozen.scoring.executions.length,
              pendingScoringN: frozen.scoring.pendingExecutionIds.length,
              controlHash: frozen.scoring.controlHash
            }
          }
        : {})
    }
  })
}

export function readEvaluationJob(
  opened: OpenedRepresentationVault,
  actor: string,
  input: { jobId: string }
): import('@shared/knowledgeHealth').EvaluationJobStatus & { allowedActions: ('pause' | 'resume' | 'retry' | 'cancel')[] } {
  namespace(opened)
  actorId(actor)
  const row = opened.connection
    .prepare(
      `SELECT j.status,r.id run_id,r.eval_plan_id,r.status run_status FROM jobs j JOIN eval_runs r ON r.job_id=j.id
    JOIN knowledge_work_confirmations c ON c.job_id=j.id WHERE j.id=? AND j.kind='knowledge.evaluate' AND c.actor=?`
    )
    .get(input.jobId, actor) as { status: string; run_id: string; eval_plan_id: string; run_status: string } | undefined
  if (!row) throw new Error('RESTRICTED')
  const status: JobHandle['status'] = ['queued', 'running', 'paused', 'failed', 'canceled'].includes(row.status)
    ? (row.status as JobHandle['status'])
    : row.status === 'done' && row.run_status === 'complete'
      ? 'complete'
      : row.status === 'done'
        ? 'partial'
        : 'failed'
  const target = processingJobTarget(input.jobId),
    active = isJobExecutionActive(opened.connection, input.jobId),
    allowedActions: ('pause' | 'resume' | 'retry' | 'cancel')[] =
      !target?.safeActions || !isJobSchedulerRunning(opened.connection)
        ? []
        : ['queued', 'running'].includes(row.status)
          ? ['pause', 'cancel']
          : row.status === 'paused'
            ? active
              ? ['cancel']
              : ['resume', 'cancel']
            : ['failed', 'canceled'].includes(row.status) && !active
              ? ['retry']
              : []
  return {
    kind: 'evaluate',
    jobId: input.jobId,
    evalRunId: row.run_id,
    evalPlanId: row.eval_plan_id,
    status,
    allowedActions,
    executionActive: active,
    reasonCodes: ['blocked', 'invalidated'].includes(row.run_status) ? [`EVALUATION_${row.run_status.toUpperCase()}`] : []
  }
}

export async function readEvaluationDetail(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: import('@shared/knowledgeHealthSchemas').HealthInput<'evaluationDetail'>
): Promise<import('@shared/knowledgeHealth').EvaluationReport> {
  const [{ readEvaluationAttribution }, { readChatTrace }] = await Promise.all([import('./attribution'), import('./traces')])
  return readEvaluationDetailIn(
    {
      ...evaluationReadRuntime(opened, actor),
      readSnapshot: (planId) => readEvaluation(opened, { planId }),
      readAttribution: (resultId) => readEvaluationAttribution(opened, actor, resultId),
      readTrace: (id) => readChatTrace(opened.connection, opened.vaultId, id)
    },
    raw
  )
}
