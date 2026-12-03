import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { EvaluationAuthorizationObservationSchema, type ExpectedCaseMatrix, type EvaluationResult } from '@shared/ragCore'
import type { ExpectedMetricOutcome } from '@shared/ragMetrics'
import type { GateDecision, GateRules, GateRuleVerdict, GatePolicyVersion } from '@shared/knowledgeHealth'
import { GateRulesSchema, healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { readEvaluation, captureEvaluationExecutionPlan } from './evaluation'
import { readFrozenDataset } from './datasets'
import { readExpectedMatrix, readExpectedOutcomes } from './evalMatrix'
import { validateIndexMembership } from './ingestCandidate'
import { jobConfigurationHash } from './jobInput'
import { captureJudgeStudyAdmission } from './judgeCalibration'
import type { JudgeStudyAssessment } from '@shared/knowledgeJudgeCalibration'
import { readEvaluationCitationCheck } from './retention'
import { readEvaluationBudgetObservation } from './evaluationBudgetRead'
import { readChatTrace } from './traces'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  formalKinds = new Set(['real_format_parse', 'retrieval_only', 'normal_chain_answer'])
const key = (value: ExpectedMetricOutcome['cell']) => JSON.stringify([value.planId, value.caseId, value.configurationId, value.repetition])
const measured = (value: ExpectedMetricOutcome | undefined, kind: EvaluationResult['resultKind']): value is EvaluationResult =>
  !!value &&
  value.resultId !== null &&
  value.resultKind === kind &&
  value.status === 'complete' &&
  ['pass', 'fail'].includes(value.caseVerdict) &&
  value.judgeType !== 'none' &&
  typeof value.rawScore === 'number' &&
  Number.isFinite(value.rawScore) &&
  typeof value.effectiveScore === 'number' &&
  Number.isFinite(value.effectiveScore)

/** Internal Main facts, constructed by the formal plan/dataset/outcome owners.
 * No IPC accepts this shape or any caller-provided score or permission flag. */
export interface GateFacts {
  policyVersion: string | null
  rules: GateRules | null
  matrix: ExpectedCaseMatrix
  cases: { caseId: string; mustPass: boolean; scenario: string }[]
  configurations: { id: string; role: 'baseline' | 'candidate' }[]
  outcomes: Record<string, ExpectedMetricOutcome[] | undefined>
  authorization: Record<string, { state: 'complete' | 'unknown'; violationCount: number | null } | undefined>
  additionalChecks?: {
    citations?: { state: 'complete'; violationCount: number; evidenceHash?: string }
    budget?: { state: 'complete'; withinBudget: boolean; evidenceHash?: string }
  }
  resultKind: EvaluationResult['resultKind'] | null
  metricVersion: string | null
  primaryDimension: string | null
  unit: string | null
  runStatus: string
  integrity: boolean
  reasons: string[]
  modelJudgeRequired?: boolean
  judgeCalibration?: { studyId: string; assessment: JudgeStudyAssessment }
}

/** Missing observations are never measured zeros. Complete first-valid
 * outcomes are supplied by evalMatrix; this function never selects a retry. */
export function decideGate(facts: GateFacts): GateDecision {
  const reasons = new Set(facts.reasons),
    rules: GateRuleVerdict[] = [],
    cases: GateDecision['caseVerdicts'] = [],
    policy = facts.rules,
    candidateIds = new Set(facts.configurations.filter((value) => value.role === 'candidate').map((value) => value.id)),
    baselineIds = new Set(facts.configurations.filter((value) => value.role === 'baseline').map((value) => value.id)),
    frozenKeys = new Set(facts.matrix.cells.map(key)),
    caseCells = new Map<string, ExpectedCaseMatrix['cells']>(),
    scenarioCells = new Map<string, Map<string, ExpectedCaseMatrix['cells']>>(),
    caseMetadata = new Map(facts.cases.map((value) => [value.caseId, value])),
    indexes = new Map<string, Map<string, ExpectedMetricOutcome>>()
  let unconfigured = !policy,
    blocked = !facts.integrity || facts.runStatus !== 'complete'
  if (!facts.integrity) reasons.add('INDEX_INTEGRITY_UNVERIFIED')
  if (facts.runStatus !== 'complete') reasons.add('EVALUATION_RUN_INCOMPLETE')
  if (!candidateIds.size || !baselineIds.size) {
    blocked = true
    reasons.add('COMPARISON_CONFIGURATION_MISSING')
  }
  for (const cell of facts.matrix.cells) {
    const selected = caseCells.get(cell.caseId) ?? []
    selected.push(cell)
    caseCells.set(cell.caseId, selected)
    const metadata = caseMetadata.get(cell.caseId)
    if (!metadata) {
      blocked = true
      reasons.add('GATE_CASE_MEMBERSHIP_INVALID')
      continue
    }
    const scenario = scenarioCells.get(metadata.scenario) ?? new Map<string, ExpectedCaseMatrix['cells']>(),
      configured = scenario.get(cell.configurationId) ?? []
    configured.push(cell)
    scenario.set(cell.configurationId, configured)
    scenarioCells.set(metadata.scenario, scenario)
  }
  const index = (metric: string) => {
    const existing = indexes.get(metric)
    if (existing) return existing
    const result = new Map<string, ExpectedMetricOutcome>()
    for (const row of facts.outcomes[metric] ?? []) {
      const identity = key(row.cell)
      if (!frozenKeys.has(identity) || result.has(identity)) {
        blocked = true
        reasons.add('GATE_MATRIX_OUTCOME_INVALID')
      } else result.set(identity, row)
    }
    indexes.set(metric, result)
    return result
  }
  const primary = facts.primaryDimension ? index(facts.primaryDimension) : new Map<string, ExpectedMetricOutcome>(),
    valid = facts.matrix.cells.filter((cell) => measured(primary.get(key(cell)), facts.resultKind!)).length
  // Only the independent, pre-frozen actual human-review owner can supply
  // calibration. A model verdict or confirmed gold cannot self-admit.
  if (
    facts.modelJudgeRequired ||
    facts.matrix.cells.some((cell) => {
      const result = primary.get(key(cell))
      return !!result?.resultId && result.judgeType === 'model'
    })
  ) {
    const calibration = facts.judgeCalibration?.assessment
    if (!calibration) {
      unconfigured = true
      reasons.add('JUDGE_CALIBRATION_HOLDOUT_NOT_COLLECTED')
    } else if (calibration.state === 'needs_review') {
      blocked = true
      reasons.add('JUDGE_CALIBRATION_HUMAN_DISAGREEMENT')
    } else if (calibration.state !== 'ready') {
      unconfigured = true
      reasons.add('JUDGE_CALIBRATION_HOLDOUT_INCOMPLETE')
    }
    for (const code of calibration?.reasons ?? []) reasons.add(code)
  }
  if (valid !== facts.matrix.cells.length) {
    blocked = true
    reasons.add('INCOMPLETE_EXPECTED_MATRIX')
  }
  rules.push({
    caseId: null,
    metric: 'effective_coverage',
    value:
      valid === facts.matrix.cells.length
        ? { state: 'known', value: 1 }
        : { state: 'unknown', value: null, reasonCode: 'INCOMPLETE_EXPECTED_MATRIX' },
    denominator: facts.matrix.cells.length,
    verdict: valid === facts.matrix.cells.length ? 'pass' : 'unscored',
    reasonCode: valid === facts.matrix.cells.length ? null : 'INCOMPLETE_EXPECTED_MATRIX'
  })
  // An execution observation is independent of a score and of today's ACL.
  // Only the selected first-valid execution for each frozen cell can supply it.
  const authorization = facts.matrix.cells.map((cell) => {
      const selected = primary.get(key(cell))
      return selected?.executionAttemptId ? facts.authorization[selected.executionAttemptId] : undefined
    }),
    authorizationComplete = authorization.every(
      (value) => value?.state === 'complete' && Number.isSafeInteger(value.violationCount) && value.violationCount! >= 0
    ),
    authorizationZero = authorizationComplete && authorization.every((value) => value!.violationCount === 0)
  if (!authorizationComplete) {
    unconfigured = true
    reasons.add('AUTHORIZATION_OBSERVATION_NOT_COLLECTED')
  } else if (!authorizationZero) {
    blocked = true
    reasons.add('AUTHORIZATION_VIOLATION_OBSERVED')
  }
  rules.push({
    caseId: null,
    metric: 'authorization_violations',
    value: authorizationComplete
      ? { state: 'known', value: authorization.reduce((total, value) => total + value!.violationCount!, 0) }
      : { state: 'unknown', value: null, reasonCode: 'AUTHORIZATION_OBSERVATION_NOT_COLLECTED' },
    denominator: facts.matrix.cells.length,
    verdict: !authorizationComplete ? 'unconfigured' : authorizationZero ? 'pass' : 'fail',
    reasonCode: authorizationZero
      ? null
      : authorizationComplete
        ? 'AUTHORIZATION_VIOLATION_OBSERVED'
        : 'AUTHORIZATION_OBSERVATION_NOT_COLLECTED'
  })
  for (const name of ['citations', 'budget'] as const)
    if (policy?.mandatoryChecks.includes(name)) {
      const observation = facts.additionalChecks?.[name],
        complete = observation?.state === 'complete',
        passed =
          complete &&
          (name === 'citations'
            ? facts.additionalChecks!.citations!.violationCount === 0
            : facts.additionalChecks!.budget!.withinBudget === true)
      if (!complete) {
        unconfigured = true
        reasons.add(name === 'budget' ? 'COMPLETE_COST_AND_BUCKET_USAGE_NOT_COLLECTED' : 'FORMAL_CITATION_CHECK_NOT_COLLECTED')
      } else if (!passed) {
        blocked = true
        reasons.add('HARD_CHECK_FAILED')
      }
      rules.push({
        caseId: null,
        metric: name,
        value: complete
          ? { state: 'known', value: passed ? 1 : 0 }
          : { state: 'unknown', value: null, reasonCode: 'HARD_CHECK_OBSERVATION_NOT_COLLECTED' },
        denominator: facts.matrix.cells.length,
        verdict: !complete ? 'unconfigured' : passed ? 'pass' : 'fail',
        reasonCode: passed ? null : !complete ? 'HARD_CHECK_OBSERVATION_NOT_COLLECTED' : 'HARD_CHECK_FAILED'
      })
    }
  const satisfies = (value: number, direction: 'at_least' | 'at_most', threshold: number) =>
    direction === 'at_least' ? value >= threshold : value <= threshold
  for (const entry of facts.cases.filter(
    (value) => value.mustPass || policy?.mustPassCaseRules.some((rule) => rule.caseId === value.caseId)
  )) {
    const configured = policy?.mustPassCaseRules.filter((value) => value.caseId === entry.caseId) ?? [],
      caseReasons = new Set<string>()
    let verdict: GateDecision['caseVerdicts'][number]['verdict'] = 'pass'
    if (!configured.length) {
      unconfigured = true
      verdict = 'unscored'
      caseReasons.add('MANDATORY_CASE_RULE_UNCONFIGURED')
    }
    for (const rule of configured) {
      const values = index(rule.metric),
        cells = (caseCells.get(entry.caseId) ?? []).filter((cell) => candidateIds.has(cell.configurationId)),
        rows = cells.map((cell) => values.get(key(cell))),
        invalidated = rows.some((row) => row?.status === 'invalidated'),
        complete = rows.length >= rule.minimumSamples && rows.every((row) => measured(row, facts.resultKind!)),
        passed =
          complete &&
          rows.every(
            (row) =>
              (row as EvaluationResult).caseVerdict === 'pass' &&
              satisfies((row as EvaluationResult).effectiveScore!, rule.direction, rule.threshold)
          ),
        ruleVerdict = invalidated ? 'invalidated' : !complete ? 'unscored' : passed ? 'pass' : 'fail'
      if (ruleVerdict !== 'pass') {
        blocked = true
        if (verdict !== 'invalidated') verdict = ruleVerdict
        caseReasons.add(invalidated ? 'MANDATORY_CASE_INVALIDATED' : !complete ? 'MANDATORY_CASE_UNSCORED' : 'MANDATORY_CASE_FAILED')
      }
      rules.push({
        caseId: entry.caseId,
        metric: rule.metric,
        value: complete
          ? {
              state: 'known',
              value: rows.reduce(
                (value, row) =>
                  rule.direction === 'at_least'
                    ? Math.min(value, (row as EvaluationResult).effectiveScore!)
                    : Math.max(value, (row as EvaluationResult).effectiveScore!),
                rule.direction === 'at_least' ? Infinity : -Infinity
              )
            }
          : { state: 'unknown', value: null, reasonCode: invalidated ? 'MANDATORY_CASE_INVALIDATED' : 'MANDATORY_CASE_UNSCORED' },
        denominator: cells.length,
        verdict: ruleVerdict,
        reasonCode: ruleVerdict === 'pass' ? null : 'MANDATORY_CASE_NOT_PASSED'
      })
    }
    cases.push({ caseId: entry.caseId, verdict, reasons: [...caseReasons] })
  }
  for (const scenario of new Set(facts.cases.map((value) => value.scenario))) {
    const configured = policy?.scenarioThresholds.filter((value) => value.scenario === scenario) ?? []
    if (!configured.length) {
      unconfigured = true
      reasons.add('SCENARIO_THRESHOLD_UNCONFIGURED')
    }
    for (const rule of configured) {
      if (rule.definitionVersion !== facts.metricVersion || rule.unit !== facts.unit) {
        unconfigured = true
        reasons.add('METRIC_DEFINITION_INCOMPARABLE')
        continue
      }
      const values = index(rule.metric),
        ids = new Set(facts.cases.filter((value) => value.scenario === scenario).map((value) => value.caseId)),
        aggregate = (configurationId: string) => {
          const rows = (scenarioCells.get(scenario)?.get(configurationId) ?? []).map((cell) => values.get(key(cell)))
          if (rows.length < rule.minimumSamples || !rows.every((row) => measured(row, facts.resultKind!))) return null
          // Incremental mean avoids overflowing a finite sum.
          return rows.reduce(
            (mean, row, index) => mean * (index / (index + 1)) + (row as EvaluationResult).effectiveScore! / (index + 1),
            0
          )
        },
        baseline = [...baselineIds].map(aggregate)
      for (const id of candidateIds) {
        const value = aggregate(id),
          complete = value !== null && baseline.every((value) => value !== null),
          passed =
            complete &&
            satisfies(value!, rule.direction, rule.threshold) &&
            baseline.every((base) => satisfies(value!, rule.direction, base!))
        if (!passed) {
          blocked = true
          reasons.add(complete ? 'SCENARIO_QUALITY_OR_REGRESSION_FAILED' : 'SCENARIO_UNSCORED')
        }
        rules.push({
          caseId: null,
          metric: rule.metric,
          value: complete ? { state: 'known', value: value! } : { state: 'unknown', value: null, reasonCode: 'SCENARIO_UNSCORED' },
          denominator: ids.size * facts.matrix.repetitions,
          verdict: !complete ? 'unscored' : passed ? 'pass' : 'fail',
          reasonCode: passed ? null : complete ? 'SCENARIO_QUALITY_OR_REGRESSION_FAILED' : 'SCENARIO_UNSCORED'
        })
      }
    }
  }
  if (policy?.mustPassCaseRules.some((rule) => !facts.cases.some((value) => value.caseId === rule.caseId))) {
    unconfigured = true
    reasons.add('GATE_CASE_RULE_OUTSIDE_DATASET')
  }
  if (!facts.resultKind || !formalKinds.has(facts.resultKind)) reasons.add('DIAGNOSTIC_RESULT_KIND_NOT_PUBLISHABLE')
  if (!policy) reasons.add('GATE_POLICY_UNCONFIGURED')
  const decision: GateDecision['decision'] =
    !facts.resultKind || !formalKinds.has(facts.resultKind)
      ? 'incomparable'
      : blocked
        ? 'blocked'
        : unconfigured
          ? 'unconfigured'
          : cases.some((value) => value.verdict !== 'pass') || reasons.size
            ? 'blocked'
            : 'pass'
  return { decision, policyVersion: facts.policyVersion, rules, caseVerdicts: cases, reasons: [...reasons].sort() }
}

interface PolicyRow {
  id: string
  policy_version: string
  mandatory_checks: string
  must_pass_case_rules: string
  scenario_thresholds: string
  sample_rules: string
  created_at: number
}
function readPolicy(opened: OpenedRepresentationVault, id: string) {
  const row = opened.connection.prepare('SELECT * FROM quality_gate_policies WHERE id=?').get(id) as PolicyRow | undefined
  if (!row) throw new Error('GATE_POLICY_UNCONFIGURED')
  const rules = GateRulesSchema.parse({
      mandatoryChecks: JSON.parse(row.mandatory_checks),
      mustPassCaseRules: JSON.parse(row.must_pass_case_rules),
      scenarioThresholds: JSON.parse(row.scenario_thresholds)
    }),
    samples = z
      .strictObject({ encoding: z.literal('health-gate-policy-v1'), basePolicyVersion: z.string().nullable() })
      .parse(JSON.parse(row.sample_rules))
  return { row, rules, samples }
}
function namespace(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection || opened.connection.readonly) throw new Error('WRONG_VAULT')
  return assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
export interface PreparedGate {
  readonly decision: GateDecision
  readonly digest: string
  readonly proofDigest: string
  readonly input: HealthInput<'gate'>
  readonly planId: string
  assertCurrent(): void
}

/** Historical quality identity, not a live approval or an authority to publish.
 * Callers must reconstruct the current gate and retain its synchronous guard. */
export function gateProofMatches(recorded: unknown, current: Pick<PreparedGate, 'planId' | 'proofDigest'>): boolean {
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) return false
  const value = recorded as Record<string, unknown>
  return value.encoding === 'health-gate-run-v1' && value.planId === current.planId && value.proofDigest === current.proofDigest
}

export class QualityGates {
  constructor(
    private readonly opened: OpenedRepresentationVault,
    private readonly actor: string
  ) {}
  savePolicy(raw: HealthInput<'saveGatePolicy'>): GatePolicyVersion {
    const input = healthInputs.saveGatePolicy.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    if (input.vaultId !== this.opened.vaultId || !this.actor.trim()) throw new Error('WRONG_VAULT')
    return db
      .transaction(() => {
        const current = db.prepare('SELECT id FROM quality_gate_policies ORDER BY rowid DESC LIMIT 1').get() as { id: string } | undefined
        if ((input.basePolicyVersion ?? null) !== (current?.id ?? null)) throw new Error('STALE_INPUT')
        const id = uuidv7(),
          createdAt = Date.now()
        db.prepare(
          'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,?)'
        ).run(
          id,
          id,
          JSON.stringify(input.rules.mandatoryChecks),
          JSON.stringify(input.rules.mustPassCaseRules),
          JSON.stringify(input.rules.scenarioThresholds),
          JSON.stringify({ encoding: 'health-gate-policy-v1', basePolicyVersion: input.basePolicyVersion ?? null }),
          createdAt
        )
        return { id, vaultId: this.opened.vaultId, rules: input.rules, createdAt, basePolicyVersion: input.basePolicyVersion ?? null }
      })
      .immediate()
  }
  async prepare(raw: HealthInput<'gate'>): Promise<PreparedGate> {
    const input = healthInputs.gate.parse(raw),
      opened = this.opened,
      db = opened.connection
    namespace(opened)
    if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    const run = db.prepare('SELECT eval_plan_id,status FROM eval_runs WHERE id=?').get(input.evalRunId) as
      { eval_plan_id: string; status: string } | undefined
    if (!run) throw new Error('NOT_FOUND')
    const frozen = readExpectedMatrix(db, run.eval_plan_id)
    if (frozen.plan.confirmation_actor !== this.actor) throw new Error('RESTRICTED')
    if (frozen.plan.candidate_manifest_id !== input.candidateManifestId || frozen.plan.gate_policy_id !== input.policyVersion)
      throw new Error('STALE_INPUT')
    const evaluation = await readEvaluation(opened, { planId: frozen.plan.id })
    let executionControl: Awaited<ReturnType<typeof captureEvaluationExecutionPlan>> | null = null
    try {
      executionControl = await captureEvaluationExecutionPlan(opened, this.actor, frozen.plan.id)
    } catch {
      /* The existing reader still supplies invalidation drill-down. No absent control can authorize a pass. */
    }
    let judgeAdmission: Awaited<ReturnType<typeof captureJudgeStudyAdmission>> = null
    if (executionControl?.plan.judgeBinding) {
      try {
        judgeAdmission = await captureJudgeStudyAdmission(opened, this.actor, {
          datasetVersionId: executionControl.plan.datasetVersionId,
          metricVersion: executionControl.plan.metricVersion
        })
      } catch {
        /* Missing or stale independent evidence cannot admit a model result. */
      }
    }
    const dataset = executionControl?.dataset ?? (await readFrozenDataset(opened, { versionId: frozen.plan.dataset_version_id })),
      policy = readPolicy(opened, input.policyVersion),
      access = createKnowledgeAccess(db, opened.vaultId),
      configurationStamp = () => ({
        configuration: jobConfigurationHash(db),
        providers: db.prepare('SELECT id,enabled,deleted_at,updated_at FROM providers ORDER BY id').all(),
        currentPolicy: db.prepare('SELECT id FROM quality_gate_policies ORDER BY rowid DESC LIMIT 1').get()
      }),
      stamp = () => hash({ epoch: access.policyStamp().epoch, ...configurationStamp() }),
      capturedStamp = stamp(),
      dimension =
        executionControl?.definition.dimension ??
        policy.rules.mustPassCaseRules[0]?.metric ??
        policy.rules.scenarioThresholds[0]?.metric ??
        null,
      currentCases = new Map(
        dataset.cases.map((value) => [value.caseId, { availability: value.availability, reasonCode: value.reasonCode }])
      ),
      dimensions = [
        ...new Set(
          [
            dimension,
            ...policy.rules.mustPassCaseRules.map((value) => value.metric),
            ...policy.rules.scenarioThresholds.map((value) => value.metric)
          ].filter((value): value is string => !!value)
        )
      ],
      calculate = () => {
        namespace(opened)
        dataset.assertCurrent()
        executionControl?.assertConfigurationCurrent()
        judgeAdmission?.assertCurrent()
        const live = db.prepare('SELECT status FROM eval_runs WHERE id=?').get(input.evalRunId) as { status: string },
          outcomes = Object.fromEntries(
            dimensions.map((metric) => [
              metric,
              evaluation.outcomes === null
                ? undefined
                : (readExpectedOutcomes(db, frozen.plan.id, { dimension: metric, currentCases }).outcomes ?? undefined)
            ])
          ),
          manifest = new RepresentationStore(opened).getManifest({ vaultId: opened.vaultId, id: input.candidateManifestId }),
          latest = db.prepare('SELECT id FROM quality_gate_policies ORDER BY rowid DESC LIMIT 1').get() as { id: string } | undefined,
          authorization: GateFacts['authorization'] = {},
          authorizationStored = (db.prepare('PRAGMA table_info(eval_execution_attempts)').all() as { name: string }[]).some(
            (value) => value.name === 'authorization_observation'
          )
        if (authorizationStored && dimension)
          for (const selected of outcomes[dimension] ?? []) {
            if (!selected.executionAttemptId || !selected.resultId) continue
            const row = db
              .prepare(
                `SELECT e.authorization_observation,e.run_id,e.matrix_cell_id,m.source_bindings
            FROM eval_execution_attempts e JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id
            WHERE e.id=? AND e.run_id=? AND m.plan_id=? AND m.case_id=? AND m.configuration_id=? AND m.repetition=?`
              )
              .get(
                selected.executionAttemptId,
                selected.runId,
                frozen.plan.id,
                selected.cell.caseId,
                selected.cell.configurationId,
                selected.cell.repetition
              ) as { authorization_observation: string | null; run_id: string; matrix_cell_id: string; source_bindings: string } | undefined
            if (!row?.authorization_observation) continue
            try {
              const value = EvaluationAuthorizationObservationSchema.parse(JSON.parse(row.authorization_observation))
              if (
                value.planId === frozen.plan.id &&
                value.runId === row.run_id &&
                value.matrixCellId === row.matrix_cell_id &&
                value.executionAttemptId === selected.executionAttemptId &&
                value.controlHash === frozen.plan.control_hash &&
                value.sourceBindingsHash === payloadHash(row.source_bindings)
              )
                authorization[selected.executionAttemptId] = value
            } catch {
              /* Unknown evidence cannot establish a zero. */
            }
          }
        const additionalChecks: GateFacts['additionalChecks'] = {}
        if (
          executionControl &&
          policy.rules.mandatoryChecks.includes('citations') &&
          evaluation.plan?.resultKind === 'normal_chain_answer'
        ) {
          const selected = outcomes[dimension ?? ''] ?? []
          if (selected.length === frozen.matrix.cells.length && selected.every((row) => measured(row, 'normal_chain_answer'))) {
            const checks = selected.map((row) => readEvaluationCitationCheck(db, opened.vaultId, row))
            if (checks.every((check) => check !== null)) {
              additionalChecks.citations = {
                state: 'complete',
                violationCount: checks.filter((check) => !check.passed).length,
                evidenceHash: hash(checks)
              }
            }
          }
        }
        if (executionControl && policy.rules.mandatoryChecks.includes('budget')) {
          const observed = readEvaluationBudgetObservation(
            {
              ...opened,
              actor: this.actor,
              assertNamespace: () => namespace(opened),
              createAccess: () => access,
              readTrace: (id) => readChatTrace(db, opened.vaultId, id)
            },
            executionControl.plan
          )
          if (observed)
            additionalChecks.budget = { state: 'complete', withinBudget: observed.withinBudget, evidenceHash: observed.evidenceHash }
        }
        const facts: GateFacts = {
            policyVersion: input.policyVersion,
            rules: policy.rules,
            matrix: frozen.matrix,
            cases: dataset.cases.map(({ caseId, mustPass, scenario }) => ({ caseId, mustPass, scenario })),
            configurations: evaluation.plan?.configurations.map(({ id, role }) => ({ id, role })) ?? [],
            outcomes,
            authorization,
            ...(Object.keys(additionalChecks).length ? { additionalChecks } : {}),
            modelJudgeRequired: !!executionControl?.plan.judgeBinding,
            ...(judgeAdmission ? { judgeCalibration: { studyId: judgeAdmission.studyId, assessment: judgeAdmission.assessment } } : {}),
            resultKind: evaluation.plan?.resultKind ?? null,
            metricVersion: evaluation.plan?.metricVersion ?? null,
            primaryDimension: dimension,
            unit: executionControl?.definition.unit ?? evaluation.metrics?.overall.unit ?? null,
            runStatus: live.status,
            integrity: validateIndexMembership(opened, manifest),
            reasons: [
              ...(evaluation.reasonCode ? [evaluation.reasonCode] : []),
              ...(!executionControl ? ['FORMAL_EXECUTION_CONTROL_UNAVAILABLE'] : []),
              ...(latest?.id !== input.policyVersion ? ['GATE_POLICY_CHANGED'] : []),
              ...(['rejected', 'rejecting', 'failed', 'canceled', 'building'].includes(manifest.state) ? ['CANDIDATE_NOT_READY'] : [])
            ]
          },
          decision = decideGate(facts)
        return {
          decision,
          // The live digest remains sensitive to every policy epoch change.
          digest: hash({ facts, decision, stamp: stamp(), planHash: frozen.plan.plan_hash }),
          // A later ordinary conversation increments the global epoch. It must
          // not erase this publication's immutable quality identity. All facts,
          // original bindings and current configuration are still reconstructed
          // above, and the separate live guard still protects the final commit.
          proofDigest: hash({
            encoding: 'health-gate-proof-v1',
            facts,
            decision,
            configuration: configurationStamp(),
            planHash: frozen.plan.plan_hash,
            controlHash: executionControl?.plan.controlHash ?? null,
            generationBinding: executionControl?.plan.modelBinding?.configurationHash ?? null,
            judgeBinding: executionControl?.plan.judgeBinding?.modelBinding.configurationHash ?? null,
            sourceBindings: frozen.cells.map(({ id, source_bindings }) => ({ id, hash: payloadHash(source_bindings) }))
          })
        }
      },
      captured = db.transaction(calculate)()
    return freeze({
      ...captured,
      input,
      planId: frozen.plan.id,
      assertCurrent: () => {
        if (stamp() !== capturedStamp || calculate().digest !== captured.digest) throw new Error('STALE_INPUT')
      }
    })
  }
  async gate(raw: HealthInput<'gate'>): Promise<GateDecision> {
    const prepared = await this.prepare(raw),
      db = this.opened.connection
    return db
      .transaction(() => {
        prepared.assertCurrent()
        const id = uuidv7(),
          value = prepared.decision,
          manifest = new RepresentationStore(this.opened).getManifest({
            vaultId: this.opened.vaultId,
            id: prepared.input.candidateManifestId
          })
        db.prepare(
          'INSERT INTO quality_gate_runs(id,policy_id,eval_run_id,"values",denominators,decision,reasons,created_at) VALUES(?,?,?,?,?,?,?,?)'
        ).run(
          id,
          prepared.input.policyVersion,
          prepared.input.evalRunId,
          JSON.stringify({
            encoding: 'health-gate-run-v1',
            digest: prepared.digest,
            proofDigest: prepared.proofDigest,
            planId: prepared.planId,
            decision: value
          }),
          JSON.stringify(value.rules.map(({ metric, denominator }) => ({ metric, denominator }))),
          value.decision,
          JSON.stringify(value.reasons),
          Date.now()
        )
        if (['candidate_ready', 'gate_passed', 'gate_blocked', 'unconfigured'].includes(manifest.state))
          db.prepare("UPDATE index_manifests SET state='evaluating' WHERE id=?").run(manifest.ref.id)
        if (['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured'].includes(manifest.state))
          db.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(
            value.decision === 'pass' ? 'gate_passed' : value.decision === 'unconfigured' ? 'unconfigured' : 'gate_blocked',
            manifest.ref.id
          )
        return value
      })
      .immediate()
  }
}
