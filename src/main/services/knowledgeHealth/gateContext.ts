import { z } from 'zod'
import type { GateContext, GateEvaluationSummary, GatePolicyVersion } from '@shared/knowledgeHealth'
import { GateRulesSchema, healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { DomainIdSchema, EvaluationModeSchema, ResultKindSchema } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { PublicationOwner } from './publication'
import { createKnowledgeAccess } from './access'
import { healthPageStart, nextHealthCursor } from './healthPages'

type RunRow = {
  id: string
  eval_plan_id: string
  dataset_version_id: string
  gate_policy_id: string | null
  status: string
  result_kind: string | null
  evaluation_mode: string | null
  created_at: number
  job_id: string | null
}
const runState = z.enum([
  'queued',
  'running',
  'paused',
  'complete',
  'partial',
  'blocked',
  'failed',
  'canceled',
  'invalidated',
  'not_collected'
])
function summary(row: RunRow): GateEvaluationSummary {
  const state = runState.safeParse(row.status),
    kind = ResultKindSchema.safeParse(row.result_kind),
    mode = EvaluationModeSchema.safeParse(row.evaluation_mode),
    policy = DomainIdSchema.safeParse(row.gate_policy_id),
    collected = state.success && kind.success && mode.success && !!row.job_id
  return {
    evalRunId: DomainIdSchema.parse(row.id),
    evalPlanId: DomainIdSchema.parse(row.eval_plan_id),
    datasetVersionId: DomainIdSchema.parse(row.dataset_version_id),
    policyVersion: policy.success ? policy.data : null,
    status: collected ? state.data : 'not_collected',
    resultKind: kind.success ? kind.data : null,
    evaluationMode: mode.success ? mode.data : null,
    createdAt: z.number().int().nonnegative().safe().parse(row.created_at),
    reasonCode: collected ? null : 'EVALUATION_PROVENANCE_UNKNOWN'
  }
}

function readPolicy(opened: OpenedRepresentationVault, id: string): GatePolicyVersion | null {
  const row = opened.connection
    .prepare(
      'SELECT id,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at FROM quality_gate_policies WHERE id=?'
    )
    .get(id) as
    | {
        id: string
        mandatory_checks: string
        must_pass_case_rules: string
        scenario_thresholds: string
        sample_rules: string
        created_at: number
      }
    | undefined
  if (!row) return null
  if (
    Buffer.byteLength(row.mandatory_checks + row.must_pass_case_rules + row.scenario_thresholds + row.sample_rules, 'utf8') >
    32 * 1024 * 1024
  )
    throw new Error('RESOURCE_LIMIT')
  try {
    const rules = GateRulesSchema.parse({
        mandatoryChecks: JSON.parse(row.mandatory_checks),
        mustPassCaseRules: JSON.parse(row.must_pass_case_rules),
        scenarioThresholds: JSON.parse(row.scenario_thresholds)
      }),
      sample = z
        .strictObject({ encoding: z.literal('health-gate-policy-v1'), basePolicyVersion: z.string().nullable() })
        .parse(JSON.parse(row.sample_rules))
    return {
      id: row.id,
      vaultId: opened.vaultId,
      rules,
      createdAt: z.number().int().nonnegative().safe().parse(row.created_at),
      basePolicyVersion: sample.basePolicyVersion
    }
  } catch {
    throw new Error('NO_PAYLOAD')
  }
}

/** Read an exact historical policy for an editor; a newer policy never rebases
 * its basePolicyVersion. No preview, policy or gate verdict is produced. */
export function captureManualGatePolicy(opened: OpenedRepresentationVault, versionId: string | null) {
  const policy = versionId ? readPolicy(opened, versionId) : null
  if (versionId && !policy) throw new Error('NOT_FOUND')
  const fingerprint = payloadHash(JSON.stringify(policy)),
    assertCurrent = () => {
      createKnowledgeAccess(opened.connection, opened.vaultId).policyStamp()
      if (payloadHash(JSON.stringify(versionId ? readPolicy(opened, versionId) : null)) !== fingerprint) throw new Error('STALE_INPUT')
    }
  assertCurrent()
  return { identity: { id: versionId, fingerprint }, parentIds: [] as string[], assertCurrent }
}

/** Metadata discovery only. PublicationOwner supplies candidate authority;
 * this reader creates no pass verdict, preview token, graph row or task. */
export async function readGateContext(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'gateContext'>
): Promise<GateContext> {
  const input = healthInputs.gateContext.parse(raw)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  if (!actor.trim()) throw new Error('RESTRICTED')
  const owner = new PublicationOwner(opened, actor)
  owner.candidateVersion(input.candidateManifestId)
  // Current-vault publication metadata retains the same live Main owner across
  // original-file awaits. No writable SQLite transaction spans the await.
  const readCurrentness = await owner.captureCandidateCurrentness(input.candidateManifestId)
  return opened.connection.transaction((): GateContext => {
    const db = opened.connection,
      version = owner.candidateVersion(input.candidateManifestId),
      store = new RepresentationStore(opened),
      manifest = store.getManifest({ vaultId: opened.vaultId, id: input.candidateManifestId }),
      active = store.active(),
      membership = db
        .prepare(
          'SELECT count(*) n,max(r.rowid) latest FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.candidate_manifest_id=? AND p.confirmation_actor=? AND p.frozen_at IS NOT NULL'
        )
        .get(input.candidateManifestId, actor) as { n: number; latest: number | null },
      pageSize = input.pageSize ?? 50,
      digest = payloadHash(
        JSON.stringify({
          kind: 'gate-context-runs',
          actor,
          vaultId: opened.vaultId,
          candidate: input.candidateManifestId,
          selected: input.evalRunId ?? null,
          pageSize,
          membership,
          policyEpoch: createKnowledgeAccess(db, opened.vaultId).policyStamp().epoch
        })
      ),
      page = healthPageStart(db, digest, input.cursor),
      columns =
        'SELECT r.id,r.eval_plan_id,p.dataset_version_id,r.status,r.created_at,r.job_id,p.gate_policy_id,p.result_kind,p.evaluation_mode FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.candidate_manifest_id=? AND p.confirmation_actor=? AND p.frozen_at IS NOT NULL',
      rows = db
        .prepare(columns + ' ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?')
        .all(input.candidateManifestId, actor, pageSize, page.offset) as RunRow[],
      selected = input.evalRunId
        ? (db.prepare(columns + ' AND r.id=?').get(input.candidateManifestId, actor, input.evalRunId) as RunRow | undefined)
        : undefined
    if (input.evalRunId && !selected) throw new Error('NOT_FOUND')
    const selectedEvaluation = selected ? summary(selected) : null,
      frozenPolicy = selectedEvaluation?.policyVersion ? readPolicy(opened, selectedEvaluation.policyVersion) : null,
      current = db.prepare('SELECT id FROM quality_gate_policies ORDER BY rowid DESC LIMIT 1').get() as { id: string } | undefined,
      end = page.offset + rows.length
    return {
      vaultId: opened.vaultId,
      candidate: {
        manifestId: manifest.ref.id,
        baseManifestId: manifest.baseManifestId,
        purpose: manifest.purpose,
        state: manifest.state,
        version,
        currentness: readCurrentness()
      },
      active: active ? { manifestId: active.manifest.id, sequence: active.sequence } : null,
      evaluations: {
        items: rows.map(summary),
        total: { state: 'known', value: membership.n },
        nextCursor: end < membership.n ? nextHealthCursor(db, digest, { ...page, offset: end }) : null
      },
      selectedEvaluation,
      frozenPolicy,
      currentPolicyVersion: current?.id ?? null,
      policyReasonCode: !selectedEvaluation ? 'NO_EVALUATION_SELECTED' : !frozenPolicy ? 'GATE_POLICY_UNCONFIGURED' : null
    }
  })()
}
