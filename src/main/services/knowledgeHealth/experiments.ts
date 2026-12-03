import { z } from 'zod'
import { EvaluationConfigurationSchema, Sha256Schema, type EvaluationPlan, type MetricResult, type SourceRef } from '@shared/ragCore'
import {
  CloneExperimentInputSchema,
  ReadExperimentComparisonInputSchema,
  ExperimentControlSchema,
  ExperimentVariableSchema,
  type CloneExperimentPreview,
  type ExperimentComparison,
  type ExperimentControls,
  type ExperimentOutcome,
  type ExperimentCaseComparison
} from '@shared/knowledgeExperiments'
import type { HealthErrorCode, HealthResult } from '@shared/knowledgeHealth'
import type { ExpectedMetricOutcome } from '@shared/ragMetrics'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { userId } from '../device'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { assertEvaluationJobOwner } from './evaluationExecution'
import { readFrozenDataset } from './datasets'
import { datasetDependencyRoots } from './datasetDependencies'
import { captureEvaluationExecutionPlan, previewEvaluation, readEvaluation } from './evaluation'
import { compareEvaluationMetricValues } from './evaluationAnalysis'
import { readStoredRecipe } from './processingRecipe'
import { healthContext } from './healthContext'
import { workResult } from './evaluationService'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function current(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection || !opened.connection.open) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  return createKnowledgeAccess(opened.connection, opened.vaultId)
}
function authorize(opened: OpenedRepresentationVault, roots: readonly SourceRef[]) {
  const access = current(opened)
  for (const root of roots) {
    const metadata = access.visibleMetadata(root),
      persistence = access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } })
    if (
      root.vaultId !== opened.vaultId ||
      !metadata ||
      metadata.private ||
      persistence.decision !== 'allowed' ||
      persistence.retention.bodyStorage !== 'persistent' ||
      (persistence.retention.expiresAt !== null && persistence.retention.expiresAt <= Date.now()) ||
      access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed'
    )
      throw new Error('RESTRICTED')
  }
}
function owner(opened: OpenedRepresentationVault, actor: string, runId: string) {
  current(opened)
  const db = opened.connection,
    read = () =>
      db
        .prepare(
          `SELECT r.eval_plan_id,r.job_id,j.payload job_payload,p.confirmation_actor,p.dataset_version_id,p.configurations
    FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id JOIN jobs j ON j.id=r.job_id WHERE r.id=?`
        )
        .get(runId) as
        | {
            eval_plan_id: string
            job_id: string | null
            job_payload: string
            confirmation_actor: string | null
            dataset_version_id: string
            configurations: string
          }
        | undefined,
    row = read()
  if (!row) throw new Error('NOT_FOUND')
  if (!row.job_id || row.confirmation_actor !== actor) throw new Error('RESTRICTED')
  const receipt = assertEvaluationJobOwner(opened, row.job_id)
  if (receipt.actor !== actor || receipt.evalRunId !== runId || receipt.evalPlanId !== row.eval_plan_id) throw new Error('RESTRICTED')
  const roots = () => {
    const cases = db.prepare('SELECT scope FROM eval_cases WHERE version_id=? ORDER BY id').all(row.dataset_version_id) as {
        scope: string
      }[],
      atoms = db
        .prepare('SELECT root_type,root_id FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id')
        .all(row.dataset_version_id) as { root_type: string; root_id: string }[],
      configurations = z.array(EvaluationConfigurationSchema).parse(JSON.parse(row.configurations)),
      store = new RepresentationStore(opened),
      members = configurations.flatMap((c) => store.getManifest({ vaultId: opened.vaultId, id: c.manifestId }).roots)
    return datasetDependencyRoots(opened.vaultId, cases, [...atoms, ...members.map((m) => ({ root_type: m.rootType, root_id: m.rootId }))])
  }
  const capturedRoots = roots(),
    policy = current(opened).policyStamp().epoch,
    epochs = () =>
      capturedRoots.map((root) =>
        db.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(root.entityType, root.entityId)
      ),
    capturedEpochs = epochs()
  authorize(opened, capturedRoots)
  return {
    row,
    roots: capturedRoots,
    assertCurrent() {
      current(opened)
      authorize(opened, capturedRoots)
      if (
        current(opened).policyStamp().epoch !== policy ||
        !same(read(), row) ||
        !same(roots(), capturedRoots) ||
        !same(epochs(), capturedEpochs) ||
        !same(assertEvaluationJobOwner(opened, row.job_id!), receipt)
      )
        throw new Error('STALE_INPUT')
    }
  }
}
type Plan = Omit<EvaluationPlan, 'frozenAt'> & { frozenAt?: number }
type Descriptor = { [K in z.infer<typeof ExperimentControlSchema>]: unknown }
function descriptor(opened: OpenedRepresentationVault, plan: Plan, configurationId: string): Descriptor {
  const configuration = plan.configurations.find((c) => c.id === configurationId)
  if (!configuration) throw new Error('INVALID_INPUT')
  const db = opened.connection,
    manifest = new RepresentationStore(opened).getManifest({ vaultId: opened.vaultId, id: configuration.manifestId }),
    strategy = db.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(configuration.manifestId) as {
      strategy_hash: string
    },
    revisions = db
      .prepare(
        `SELECT r.id,r.root_type,r.root_id,r.original_content_hash,r.source_epoch,r.parser_profile_id,r.recipe_id,r.availability
      FROM index_manifest_entries m JOIN representation_revisions r ON r.id=m.revision_id WHERE m.manifest_id=? ORDER BY r.root_type,r.root_id`
      )
      .all(configuration.manifestId) as {
      id: string
      root_type: string
      root_id: string
      original_content_hash: string | null
      source_epoch: number
      parser_profile_id: string | null
      recipe_id: string | null
      availability: string
    }[]
  const roots = revisions.map((row) => [row.root_type, row.root_id]),
    unknown = Symbol('unknown')
  const originals =
    revisions.length === manifest.roots.length &&
    revisions.every((row) => row.availability === 'available' && Sha256Schema.safeParse(row.original_content_hash).success)
      ? revisions.map((row) => [row.root_type, row.root_id, row.original_content_hash, row.source_epoch])
      : unknown
  const parsers = revisions.map((row) => {
    const profile = row.parser_profile_id
      ? db
          .prepare(
            'SELECT engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash FROM parser_profiles WHERE id=?'
          )
          .get(row.parser_profile_id)
      : null
    return profile ? [row.root_type, row.root_id, profile] : unknown
  })
  const recipes = revisions.map((row) => {
    try {
      return [row.root_type, row.root_id, readStoredRecipe(db, row.recipe_id!).config]
    } catch {
      return unknown
    }
  })
  const model = plan.modelBinding ? { ...plan.modelBinding, id: undefined } : null,
    judge = plan.judgeBinding ? { ...plan.judgeBinding, modelBinding: { ...plan.judgeBinding.modelBinding, id: undefined } } : null
  const lexical = db
      .prepare(
        `SELECT c.id,c.content_hash FROM manifest_lexical_members m JOIN lexical_index_entries e ON e.id=m.lexical_entry_id
    JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id WHERE m.manifest_id=? ORDER BY c.id`
      )
      .all(configuration.manifestId),
    vector = db
      .prepare(
        `SELECT p.id,p.actual_input_hash FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id
    JOIN retrieval_projections p ON p.id=e.projection_id WHERE m.manifest_id=? ORDER BY p.id`
      )
      .all(configuration.manifestId)
  return {
    dataset: [plan.datasetVersionId, plan.datasetHash, plan.rubricHash],
    source_originals: originals === unknown ? undefined : [roots, originals],
    case_matrix: [plan.caseIds, plan.repetitions, plan.configurations.length],
    mode: [plan.evaluationMode, plan.resultKind],
    scorer: [plan.metricVersion, plan.judgePromptHash, plan.judgeParserHash, plan.gatePolicyVersion],
    execution: plan.executionPolicy ?? undefined,
    judge,
    budget: plan.budget,
    selection: plan.resultSelection,
    generation: model,
    strategy: [strategy.strategy_hash, manifest.lexicalBinding.serializationVersion, lexical, vector],
    revision: revisions.map((row) => [row.root_type, row.root_id, row.id]),
    parser: parsers.includes(unknown) ? undefined : parsers,
    recipe: recipes.includes(unknown) ? undefined : recipes,
    embedding: manifest.embeddingProfileId
      ? db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(manifest.embeddingProfileId)
      : manifest.vectorBinding.state === 'vector_unavailable'
        ? null
        : undefined
  }
}
function controls(left: Descriptor, right: Descriptor): ExperimentControls {
  const checks = ExperimentControlSchema.options.map((control) => ({
      control,
      state:
        left[control] === undefined || right[control] === undefined
          ? ('unknown' as const)
          : same(left[control], right[control])
            ? ('same' as const)
            : ('changed' as const)
    })),
    changedVariables = ExperimentVariableSchema.options.filter((axis) => checks.some((c) => c.control === axis && c.state === 'changed')),
    fixed = checks.filter((c) => !ExperimentVariableSchema.options.includes(c.control as z.infer<typeof ExperimentVariableSchema>)),
    unknown = checks.some((c) => c.state === 'unknown'),
    fixedChanged = fixed.some((c) => c.state === 'changed'),
    valid = !unknown && !fixedChanged && changedVariables.length === 1,
    reasonCodes = unknown
      ? ['CONTROL_EVIDENCE_UNAVAILABLE']
      : fixedChanged
        ? ['FIXED_CONTROL_CHANGED']
        : changedVariables.length === 0
          ? ['NO_CHANGED_VARIABLE']
          : changedVariables.length > 1
            ? ['MULTIPLE_CHANGED_VARIABLES']
            : []
  return {
    state: valid ? 'single_variable' : 'incomparable',
    variable: valid ? changedVariables[0] : null,
    changedVariables,
    checks,
    basisHash: valid
      ? hash({
          version: 'owned-experiment-basis-v1',
          variable: changedVariables[0],
          fixed: checks.filter((c) => c.control !== changedVariables[0]).map((c) => [c.control, left[c.control]])
        })
      : null,
    reasonCodes
  }
}

/** A clone is a new actual evaluation preview. It preserves the source's
 * immutable controls and never edits its plan/matrix or starts a model. The
 * existing confirmation/queue remains the sole execution path. */
export async function previewCloneExperimentIn(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<CloneExperimentPreview> {
  const input = CloneExperimentInputSchema.parse(raw)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const source = owner(opened, actor, input.sourceRunId),
    capture = await captureEvaluationExecutionPlan(opened, actor, source.row.eval_plan_id)
  source.assertCurrent()
  capture.dataset.assertCurrent()
  capture.assertConfigurationCurrent()
  if (!capture.plan.executionPolicy) throw new Error('UNSUPPORTED')
  const change = input.change,
    selected =
      change.type === 'manifest' ? capture.plan.configurations.find((c) => c.id === change.configurationId) : capture.plan.configurations[0]
  if (!selected) throw new Error('INVALID_INPUT')
  let request = { ...capture.request, configurations: capture.request.configurations.map((c) => ({ ...c })) }
  if (change.type === 'manifest') {
    const manifest = new RepresentationStore(opened).getManifest({ vaultId: opened.vaultId, id: change.manifestId }),
      stored = opened.connection.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(manifest.ref.id) as {
        strategy_hash: string
      }
    authorize(
      opened,
      manifest.roots.map((root) => ({ vaultId: opened.vaultId, entityType: root.rootType as 'source' | 'note', entityId: root.rootId }))
    )
    request = {
      ...request,
      baseManifestId: selected.role === 'baseline' ? manifest.ref.id : request.baseManifestId,
      candidateManifestId: selected.role === 'candidate' ? manifest.ref.id : request.candidateManifestId,
      configurations: request.configurations.map((c) =>
        c.role === selected.role
          ? {
              ...c,
              manifestId: manifest.ref.id,
              strategyHash: stored.strategy_hash,
              parserProfileId: null,
              parserBindings: [],
              changedVariables: ['retrieval' as const]
            }
          : c
      )
    }
    if (request.configurations.every((c) => c.role === 'baseline')) request.candidateManifestId = request.baseManifestId
  } else if (change.type === 'generation')
    request = {
      ...request,
      modelTarget: change.modelTarget,
      modelProfileId: null,
      configurations: request.configurations.map((c) => ({ ...c, modelProfileId: null, changedVariables: ['generation' as const] }))
    }
  const before = descriptor(opened, capture.plan, selected.id),
    preview = await previewEvaluation(opened, actor, request, { executionPolicy: capture.plan.executionPolicy })
  const retire = () =>
    opened.connection.transaction(() => {
      assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
      purgeDerivedScope(opened.connection, {
        ownerType: 'artifact',
        ownerId: `change_preview:${preview.previewToken}`,
        lifecycle: 'evaluation-preview-v1'
      })
      opened.connection.prepare("UPDATE change_previews SET availability='unavailable' WHERE id=?").run(preview.previewToken)
    })()
  let comparison: ExperimentControls
  try {
    source.assertCurrent()
    capture.dataset.assertCurrent()
    capture.assertConfigurationCurrent()
    comparison = controls(before, descriptor(opened, preview.plan, selected.id))
  } catch (error) {
    retire()
    throw error
  }
  const allowed =
    change.type === 'none'
      ? comparison.reasonCodes.length === 1 && comparison.reasonCodes[0] === 'NO_CHANGED_VARIABLE'
      : comparison.state === 'single_variable'
  if (!allowed) retire()
  return freeze({
    state: allowed ? 'ready' : 'incomparable',
    vaultId: opened.vaultId,
    previewToken: allowed ? preview.previewToken : null,
    expiresAt: allowed ? preview.expiresAt : null,
    source: { evalRunId: input.sourceRunId, planId: capture.plan.id, planHash: capture.plan.planHash, matrixHash: capture.plan.matrixHash },
    proposed: allowed
      ? {
          planId: preview.plan.id,
          planHash: preview.plan.planHash,
          matrixHash: preview.matrix.matrixHash,
          datasetVersionId: preview.plan.datasetVersionId,
          configurationCount: preview.plan.configurations.length,
          caseCount: preview.plan.caseIds.length,
          repetitions: preview.plan.repetitions,
          frozenN: preview.matrix.cells.length,
          budget: preview.plan.budget
        }
      : null,
    controls: comparison,
    execution: 'not_started',
    actualCost: { state: 'unknown', value: null, reasonCode: 'EVALUATION_NOT_EXECUTED' }
  })
}
async function snapshot(opened: OpenedRepresentationVault, actor: string, runId: string) {
  const actual = owner(opened, actor, runId)
  let proof: Awaited<ReturnType<typeof captureEvaluationExecutionPlan>> | null = null
  try {
    proof = await captureEvaluationExecutionPlan(opened, actor, actual.row.eval_plan_id)
  } catch {
    /* An unavailable current control is not historical proof. */
  }
  actual.assertCurrent()
  const dataset = proof?.dataset ?? (await readFrozenDataset(opened, { versionId: actual.row.dataset_version_id }))
  actual.assertCurrent()
  dataset.assertCurrent()
  const report = await readEvaluation(opened, { planId: actual.row.eval_plan_id })
  actual.assertCurrent()
  dataset.assertCurrent()
  if (!report.plan) throw new Error('UNSUPPORTED')
  const planId = report.plan.id,
    db = opened.connection,
    state = () =>
      hash([
        db
          .prepare(
            'SELECT v.completion_sequence,v.id,v.status,v.effective_score,v.attribution_of,v.attribution_version FROM eval_case_results v JOIN eval_runs r ON r.id=v.run_id WHERE r.eval_plan_id=? ORDER BY v.completion_sequence'
          )
          .all(planId),
        db
          .prepare(
            'SELECT e.id,e.status FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id WHERE r.eval_plan_id=? ORDER BY e.rowid'
          )
          .all(planId),
        db
          .prepare(
            'SELECT s.id,s.status FROM eval_scoring_attempts s JOIN eval_runs r ON r.id=s.owner_run_id WHERE r.eval_plan_id=? ORDER BY s.rowid'
          )
          .all(planId)
      ]),
    captured = state()
  const assertCurrent = () => {
    actual.assertCurrent()
    dataset.assertCurrent()
    proof?.assertConfigurationCurrent()
    if (state() !== captured) throw new Error('STALE_INPUT')
  }
  return { report, plan: report.plan, metadataProven: proof !== null, assertCurrent }
}
function outcome(value: ExpectedMetricOutcome | undefined): ExperimentOutcome | null {
  if (!value) return null
  return {
    status: value.status,
    resultId: value.resultId,
    runId: value.runId,
    executionAttemptId: value.executionAttemptId,
    scoringAttemptId: value.scoringAttemptId,
    effectiveScore: 'effectiveScore' in value ? value.effectiveScore : null,
    caseVerdict: 'caseVerdict' in value ? value.caseVerdict : null,
    reasonCode: value.reasonCode
  }
}
function pointMetric(value: ExperimentOutcome, metric: MetricResult, formal: boolean): MetricResult | null {
  if (value.status !== 'complete' || value.effectiveScore === null || !formal) return null
  return {
    definitionVersion: metric.definitionVersion,
    unit: metric.unit,
    eligibleN: 1,
    frozenN: 1,
    attemptedN: 1,
    completedN: 1,
    validN: 1,
    failedN: 0,
    unscoredN: 0,
    invalidatedN: 0,
    excludedByPolicyN: 0,
    officialValue: value.effectiveScore,
    diagnosticPartial: value.effectiveScore,
    reason: null
  }
}
/** Canonical aggregation is read in full before display paging. A selected run
 * supplies real ownership, while the plan's existing first-valid policy selects
 * outcomes. Neither a filter nor the newer run can choose a better retry. */
export async function readExperimentComparisonIn(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<ExperimentComparison> {
  const input = ReadExperimentComparisonInputSchema.parse(raw)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const left = await snapshot(opened, actor, input.left.evalRunId)
  left.assertCurrent()
  const right = input.left.evalRunId === input.right.evalRunId ? left : await snapshot(opened, actor, input.right.evalRunId)
  left.assertCurrent()
  right.assertCurrent()
  const leftDescriptor = descriptor(opened, left.plan, input.left.configurationId),
    rightDescriptor = descriptor(opened, right.plan, input.right.configurationId)
  if (!left.metadataProven) leftDescriptor.execution = undefined
  if (!right.metadataProven) rightDescriptor.execution = undefined
  const compared = controls(leftDescriptor, rightDescriptor),
    a = left.report.metrics?.byConfiguration[input.left.configurationId] ?? null,
    b = right.report.metrics?.byConfiguration[input.right.configurationId] ?? null,
    overall = compareEvaluationMetricValues(a, b, compared.basisHash, compared.basisHash),
    selected = (side: typeof left, configurationId: string) => {
      const outcomes = new Map(
        side.report.outcomes
          ?.filter((v) => v.cell.configurationId === configurationId)
          .map((v) => [JSON.stringify([v.cell.caseId, v.cell.repetition]), v])
      )
      return new Map(
        side.report.matrix.cells
          .filter((c) => c.configurationId === configurationId)
          .map((c) => [
            JSON.stringify([c.caseId, c.repetition]),
            { cell: c, outcome: outcomes.get(JSON.stringify([c.caseId, c.repetition])) }
          ])
      )
    },
    l = selected(left, input.left.configurationId),
    r = selected(right, input.right.configurationId),
    caseOrder = new Map([...new Set([...left.plan.caseIds, ...right.plan.caseIds])].map((id, index) => [id, index + 1])),
    keys = [...new Set([...l.keys(), ...r.keys()])].sort((a, b) => {
      const [ac, ar] = JSON.parse(a) as [string, number],
        [bc, br] = JSON.parse(b) as [string, number]
      return ac < bc ? -1 : ac > bc ? 1 : ar - br
    }),
    formal =
      ['real_format_parse', 'retrieval_only', 'normal_chain_answer'].includes(left.plan.resultKind) &&
      left.plan.resultKind === right.plan.resultKind
  if (compared.state !== 'single_variable') {
    overall.state = 'incomparable'
    overall.delta = null
    overall.reasonCode = compared.reasonCodes[0] ?? 'CONTROL_EVIDENCE_UNAVAILABLE'
  }
  const rows: ExperimentCaseComparison[] = keys.map((key) => {
    const original = l.get(key),
      candidate = r.get(key),
      cell = original?.cell ?? candidate!.cell,
      leftValue = outcome(original?.outcome),
      rightValue = outcome(candidate?.outcome),
      unmeasured =
        !leftValue ||
        !rightValue ||
        leftValue.status !== 'complete' ||
        rightValue.status !== 'complete' ||
        leftValue.effectiveScore === null ||
        rightValue.effectiveScore === null,
      comparison =
        !unmeasured && a && b
          ? compareEvaluationMetricValues(
              pointMetric(leftValue!, a, formal),
              pointMetric(rightValue!, b, formal),
              compared.basisHash,
              compared.basisHash
            )
          : null,
      delta = compared.state === 'single_variable' && comparison?.state === 'comparable' ? comparison.delta : null
    return {
      caseId: cell.caseId,
      caseOrdinal: caseOrder.get(cell.caseId) ?? null,
      repetition: cell.repetition,
      left: leftValue,
      right: rightValue,
      state: unmeasured ? 'unmeasured' : delta === null ? 'incomparable' : delta < 0 ? 'regressed' : delta > 0 ? 'improved' : 'unchanged',
      delta,
      reasonCode: unmeasured
        ? 'PAIR_NOT_MEASURED'
        : delta === null
          ? (compared.reasonCodes[0] ?? comparison?.reasonCode ?? 'INCOMPARABLE_RESULT_KIND')
          : null
    }
  })
  const counts = {
      leftFrozenN: l.size,
      rightFrozenN: r.size,
      pairSlots: rows.length,
      comparableN: rows.filter((row) => row.delta !== null).length,
      regressedN: rows.filter((row) => row.state === 'regressed').length,
      improvedN: rows.filter((row) => row.state === 'improved').length,
      unchangedN: rows.filter((row) => row.state === 'unchanged').length,
      unmeasuredN: rows.filter((row) => row.state === 'unmeasured').length,
      incomparableN: rows.filter((row) => row.state === 'incomparable').length
    },
    identity = hash({
      vaultId: opened.vaultId,
      actor,
      left: input.left,
      right: input.right,
      leftPlan: left.plan.planHash,
      rightPlan: right.plan.planHash,
      controls: compared,
      rows,
      pageSize: input.pageSize,
      policyEpoch: current(opened).policyStamp().epoch
    }),
    decode = z.strictObject({ identity: z.string(), offset: z.number().int().positive().max(rows.length) })
  let offset = 0
  if (input.cursor) {
    try {
      const cursor = decode.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      if (cursor.identity !== identity || Buffer.from(JSON.stringify(cursor)).toString('base64url') !== input.cursor) throw new Error()
      offset = cursor.offset
    } catch {
      throw new Error('INVALID_INPUT')
    }
  }
  left.assertCurrent()
  right.assertCurrent()
  const result: ExperimentComparison = {
    vaultId: opened.vaultId,
    left: { ...input.left, planId: left.plan.id },
    right: { ...input.right, planId: right.plan.id },
    controls: compared,
    overall,
    denominatorScope: 'both_complete_frozen_matrices',
    counts,
    rows: {
      items: rows.slice(offset, offset + input.pageSize),
      nextCursor:
        offset + input.pageSize < rows.length
          ? Buffer.from(JSON.stringify({ identity, offset: offset + input.pageSize })).toString('base64url')
          : null,
      total: { state: 'known', value: rows.length, unit: 'case_repetitions' }
    }
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) throw new Error('RESOURCE_LIMIT')
  return freeze(result)
}

async function operation<T>(
  raw: unknown,
  schema: z.ZodType,
  run: (opened: OpenedRepresentationVault, actor: string, raw: unknown) => Promise<T>
): Promise<HealthResult<T>> {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    const opened = healthContext(),
      actor = userId(),
      epoch = opened.access.policyStamp().epoch,
      data = await workResult(() => run(opened, actor, parsed.data))
    current(opened)
    if (actor !== userId() || opened.access.policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
    return { ok: true, data }
  } catch (cause) {
    const allowed = new Set([
      'INVALID_INPUT',
      'WRONG_VAULT',
      'NOT_FOUND',
      'RESTRICTED',
      'RESOURCE_LIMIT',
      'PERMISSION_CHANGED',
      'STALE_INPUT',
      'CANCELED',
      'UNSUPPORTED'
    ])
    const code: HealthErrorCode = cause instanceof Error && allowed.has(cause.message) ? (cause.message as HealthErrorCode) : 'INTERNAL'
    return { ok: false, error: { code, message: code, retryable: false } }
  }
}
export const previewCloneExperiment = (raw: unknown) => operation(raw, CloneExperimentInputSchema, previewCloneExperimentIn)
export const readExperimentComparison = (raw: unknown) => operation(raw, ReadExperimentComparisonInputSchema, readExperimentComparisonIn)
