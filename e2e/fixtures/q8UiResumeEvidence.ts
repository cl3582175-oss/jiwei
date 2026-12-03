import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

export const q8ResumeHash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

/** Installed before compiled Main is imported. No route or SDK peer is added
 * by a resume; every HTTP(S) request is rejected and model attempts are audited. */
export const Q8_RESUME_NETWORK_FENCE_BOOTSTRAP = String.raw`
globalThis.__q8ResumeNetworkFence = { generations: 0, judges: 0, blockedRequests: [], outboundSends: 0, optionalCapabilityInvocationsRejected: 0 };
const q8ResumeIpcMain = require('electron').ipcMain;
const q8ResumeRegisterHandle = q8ResumeIpcMain.handle.bind(q8ResumeIpcMain);
q8ResumeIpcMain.handle = (channel, listener) => {
  if (channel !== 'today:briefing') return q8ResumeRegisterHandle(channel, listener);
  return q8ResumeRegisterHandle(channel, async (...args) => {
    const observed = { kind: 'optional-capability', capability: channel, reasonCode: 'Q8_UI_ONLY_OPTIONAL_BRIEFING_DISABLED', senderId: args[0]?.sender?.id ?? null };
    globalThis.__q8ResumeNetworkFence.optionalCapabilityInvocationsRejected++;
    require('node:fs').appendFileSync(globalThis.__q8ResumeNetworkAuditFile, JSON.stringify(observed) + '\n', { mode: 0o600 });
    throw new Error(observed.reasonCode);
  });
};
app.whenReady().then(() => {
  for (const scheme of ['http','https']) require('electron').session.defaultSession.protocol.handle(scheme, async (request) => {
    const state = globalThis.__q8ResumeNetworkFence, target = new URL(request.url);
    const body = request.method === 'POST' ? await request.text() : '';
    const model = /\/(?:messages|chat\/completions|responses)(?:\/count_tokens)?$|:(?:streamGenerateContent|generateContent|countTokens)$/.test(target.pathname)
      || /"(?:model|messages|contents)"\s*:/.test(body);
    const kind = model ? (body.includes('knowledge-answer-judge-v') ? 'judges' : 'generations') : 'other';
    if (model) state[kind]++;
    const labels = { '/v1/chat/completions': 'chat-completions', '/v1/responses': 'responses', '/v1/messages': 'messages', '/v1/messages/count_tokens': 'count-tokens' };
    const observed = { method: request.method, origin: target.origin,
      urlHash: require('node:crypto').createHash('sha256').update(request.url).digest('hex'),
      apiPathLabel: labels[target.pathname] || 'unknown', purpose: model ? kind : 'unknown', kind };
    state.blockedRequests.push(observed);
    require('node:fs').appendFileSync(globalThis.__q8ResumeNetworkAuditFile, JSON.stringify(observed) + '\n', { mode: 0o600 });
    return new Response('Q8_RESUME_NETWORK_AND_MODEL_SEND_DENIED', { status: 403 });
  });
});`

export type Q8ResumeNetworkFence = {
  generations: number
  judges: number
  outboundSends: number
  optionalCapabilityInvocationsRejected: number
  blockedRequests: {
    method: string
    origin: string
    urlHash: string
    apiPathLabel: string
    purpose: string
    kind: 'generations' | 'judges' | 'other'
  }[]
}

const hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().min(1),
  result = z.strictObject({
    id,
    matrix_cell_id: id,
    execution_attempt_id: id,
    status: z.literal('complete'),
    case_verdict: z.literal('pass'),
    effective_score: z.literal(1),
    result_kind: z.literal('normal_chain_answer')
  }),
  observation = z.object({
    evaluation: z.object({
      vaultId: id,
      originalHash: hash,
      activeHash: hash,
      matrixRowsHash: hash,
      plans: z
        .array(
          z.strictObject({
            id,
            dataset_hash: hash,
            plan_hash: hash,
            matrix_hash: hash,
            metric_version: id,
            result_kind: z.literal('normal_chain_answer'),
            frozen_at: z.number().int().positive()
          })
        )
        .length(1),
      cells: z.array(z.unknown()).length(8),
      runs: z
        .array(
          z.strictObject({
            id,
            eval_plan_id: id,
            status: z.literal('complete'),
            job_id: id,
            generation_reserved_calls: z.number().int().positive(),
            judge_reserved_calls: z.literal(8)
          })
        )
        .length(1),
      executions: z
        .array(
          z.strictObject({
            id,
            run_id: id,
            matrix_cell_id: id,
            status: z.literal('complete'),
            message_id: id,
            answer_hash: hash
          })
        )
        .length(8),
      scoring: z
        .array(
          z.strictObject({
            id,
            execution_attempt_id: id,
            status: z.literal('complete'),
            judge_reserved_calls: z.literal(1),
            raw_judgment_payload_id: id,
            raw_judgment_hash: hash
          })
        )
        .length(8),
      results: z.array(result).length(8)
    }),
    active: z.object({
      manifestId: id,
      sequence: z.number().int().positive(),
      revisionId: id,
      state: id,
      lexicalBinding: z.unknown(),
      vectorBinding: z.unknown()
    }),
    publications: z.array(z.unknown()),
    traces: z.array(z.object({ id, manifest_id: id, trace_hash: hash, payload: z.unknown() }))
  })

/** Shared byte-level basis only; each resume mode retains its own exact
 * failure preconditions and must recheck the actual product owners separately. */
export function validateQ8RetainedBasis(observations: Record<string, unknown>) {
  const eight = observation.parse(observations['native-q8-eight-sdk-cells']),
    published = observation.parse(observations['native-q8-published']),
    verified = observation.parse(observations['native-q8-ordinary-verification']),
    plan = eight.evaluation.plans[0],
    run = eight.evaluation.runs[0],
    equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  if (
    run.eval_plan_id !== plan.id ||
    verified.traces.length !== 1 ||
    q8ResumeHash(JSON.stringify(eight.evaluation.cells)) !== eight.evaluation.matrixRowsHash ||
    !equal(eight.evaluation.results, published.evaluation.results) ||
    !equal(eight.evaluation.results, verified.evaluation.results) ||
    !equal(eight.evaluation.plans, verified.evaluation.plans) ||
    !equal(published.active, verified.active) ||
    eight.evaluation.scoring.some(
      (score) =>
        !eight.evaluation.executions.some((execution) => execution.id === score.execution_attempt_id && execution.run_id === run.id)
    ) ||
    eight.evaluation.results.some(
      (value) =>
        !eight.evaluation.executions.some(
          (execution) => execution.id === value.execution_attempt_id && execution.matrix_cell_id === value.matrix_cell_id
        )
    )
  )
    throw new Error('Q8_RESUME_HISTORICAL_EIGHT_CELL_BINDING_MISMATCH')
  return { eight, published, verified, resultsHash: q8ResumeHash(JSON.stringify(eight.evaluation.results)) }
}

/** Read and validate the historical artifact without changing it or presenting
 * its locator failure as a passing full scenario. Actual retained DB/API checks
 * are a separate mandatory precondition in the opt-in resume spec. */
export function readQ8UiResumeEvidence(directory: string) {
  const originalResult = readFileSync(join(directory, 'publication-native-result.json')),
    raw = z
      .object({
        directory: id,
        passed: z.literal(false),
        appClosed: z.literal(true),
        observations: z.record(z.string(), z.unknown()),
        wires: z
          .array(
            z.object({
              hash,
              toolResults: z.number().int().min(0).max(2),
              members: z.array(z.object({ hash, actualHash: hash }))
            })
          )
          .length(30),
        failures: z.array(z.string()).length(1),
        rendererErrors: z.array(z.unknown()).length(0),
        backgroundDenied: z.array(z.unknown()).length(0),
        realProviderCalled: z.literal(false),
        issueResolutionJudges: z.literal(8)
      })
      .parse(JSON.parse(originalResult.toString())),
    receipt = z
      .object({ mainSha256Before: hash, mainSha256After: hash })
      .parse(JSON.parse(readFileSync(join(dirname(dirname(directory)), 'run-receipt.json'), 'utf8')))
  if (
    realpathSync(raw.directory) !== realpathSync(directory) ||
    receipt.mainSha256Before !== receipt.mainSha256After ||
    !raw.failures[0].includes('locator.click: Timeout') ||
    !raw.failures[0].includes('查看当前来源')
  )
    throw new Error('Q8_RESUME_UNREVIEWED_HISTORICAL_FAILURE')
  for (const [index, wire] of raw.wires.entries()) {
    if (wire.toolResults !== index % 3 || wire.members.some((member) => member.hash !== member.actualHash))
      throw new Error('Q8_RESUME_HISTORICAL_WIRE_MISMATCH')
  }
  return {
    originalResultSha256: q8ResumeHash(originalResult),
    mainSha256: receipt.mainSha256After,
    historicalSends: { generations: raw.wires.length, judges: raw.issueResolutionJudges },
    ...validateQ8RetainedBasis(raw.observations)
  }
}
