import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthContext, healthOperation } from './healthContext'
import { ChatTraceReader } from './traceReadModel'
import { readReexecutionContext } from './workService'
import { diagnoseExpectedEvidence } from './expectedEvidence'
import { readChatTrace } from './traces'
import { TraceRetentionPolicyViewSchema, TraceRetentionPolicyResultSchema } from '@shared/knowledgeTraceRetention'
import { traceRetentionPolicy, traceRetentionPolicyHash, setTraceRetention } from './retention'
import { z } from 'zod'
import type { HealthOutputs } from '@shared/knowledgeHealth'
import { CoverageDiagnosticsReader } from './coverageDiagnostics'

export function listRuns(raw: HealthInput<'listRuns'>) {
  return healthOperation('listRuns', raw, (input) => {
    const { connection, vaultId } = healthContext()
    return new ChatTraceReader(connection, vaultId).list(input)
  })
}
export function runDetail(raw: HealthInput<'runDetail'>) {
  return healthOperation('runDetail', raw, (input) => {
    const { connection, vaultId } = healthContext()
    const view = new ChatTraceReader(connection, vaultId).detail(input)
    if (view.state !== 'available' || !view.run) return view
    const opened = { connection, vaultId },
      trace = readChatTrace(connection, vaultId, input.runId)
    return {
      ...view,
      reexecutionContext: readReexecutionContext(opened, input.runId),
      ...(input.expectedSpans ? { expectedEvidence: diagnoseExpectedEvidence(opened, input.runId, input.expectedSpans) } : {}),
      ...(trace.state === 'available' && trace.payload.answer !== undefined ? { answer: trace.payload.answer } : {})
    }
  })
}

export function readTraceRetentionPolicy(raw: HealthInput<'readTraceRetentionPolicy'>) {
  return healthOperation('readTraceRetentionPolicy', raw, ({ vaultId }) => {
    const opened = healthContext()
    if (opened.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    const policy = traceRetentionPolicy(opened.connection, vaultId)
    return TraceRetentionPolicyViewSchema.parse({ vaultId, policy, policyHash: traceRetentionPolicyHash(policy) })
  })
}
/** Only an explicit confirmed mutation reaches the existing producer's atomic
 * policy and lifetime owner. Ordinary reads never enforce or change retention. */
export function setTraceRetentionPolicy(raw: HealthInput<'setTraceRetentionPolicy'>) {
  return healthOperation('setTraceRetentionPolicy', raw, ({ vaultId, policy, expectedPolicyHash }) => {
    const opened = healthContext()
    if (opened.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    const result = setTraceRetention(opened.connection, vaultId, policy, expectedPolicyHash),
      after = healthContext()
    if (after.connection !== opened.connection || after.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    return TraceRetentionPolicyResultSchema.parse({ vaultId, ...result, policyHash: traceRetentionPolicyHash(result.policy) })
  })
}

type CoverageOperation = 'readCoverageMatrix' | 'readResourceWaterfall' | 'readCoverageSupplement' | 'readCoverageWitness'
function read<K extends CoverageOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (reader: CoverageDiagnosticsReader, input: HealthInput<K>) => HealthOutputs[K]
) {
  return healthOperation(name, raw, (input) => {
    const owner = healthContext()
    if (owner.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    try {
      // These synchronous owners revalidate the trace, conversation, complete
      // dependencies and exact accepted range. No execution or grant is issued.
      return run(new CoverageDiagnosticsReader({ connection: owner.connection, vaultId: owner.vaultId }), input)
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      throw cause
    }
  })
}
export function readCoverageMatrix(raw: HealthInput<'readCoverageMatrix'>) {
  return read('readCoverageMatrix', raw, (reader, input) => reader.read(input))
}
export function readResourceWaterfall(raw: HealthInput<'readResourceWaterfall'>) {
  return read('readResourceWaterfall', raw, (reader, input) => reader.resources(input))
}
export function readCoverageSupplement(raw: HealthInput<'readCoverageSupplement'>) {
  return read('readCoverageSupplement', raw, (reader, input) => reader.supplement(input))
}
export function readCoverageWitness(raw: HealthInput<'readCoverageWitness'>) {
  return read('readCoverageWitness', raw, (reader, input) => reader.witness(input))
}
