import { z } from 'zod'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash } from '../../db/derivedPayloads'
import { createRegisteredChatRead } from './registeredChatRead'
import { createRegisteredPersistentTraceReader } from './registeredTraceReaders'
import { readRegisteredAsyncSnapshot, type RegisteredReadVault } from './registeredReadSnapshot'
import { readEvaluationDetailIn, type EvaluationDetailReadRuntime } from './evaluationRead'
import { readEvaluationBreakdownIn, readEvaluationCostIn } from './evaluationAnalysisRead'
import { listEvaluationDefinitionsIn } from './evaluationDefinitionRead'
import { assertEvaluationTraceOwnerIn } from './evaluationJobRead'
import { StaleInputError } from './staleInputError'
import type { RegisteredDomainRequest, RegisteredDomainResult } from './registeredDomainProtocol'

export const isRegisteredEvaluationOperation = (operation: string) =>
  ['evaluationDetail', 'readEvaluationBreakdown', 'readEvaluationCost', 'listEvaluationDefinitions'].includes(operation)

export async function readRegisteredEvaluation(
  vault: RegisteredReadVault,
  request: RegisteredDomainRequest
): Promise<{ domain: RegisteredDomainResult; stamp: string }> {
  const { connection, vaultId, access, assert } = vault
  if (
    !isRegisteredEvaluationOperation(request.operation) ||
    typeof request.actor !== 'string' ||
    !request.actor ||
    request.actor.length > 128 ||
    !Number.isSafeInteger(request.offset) ||
    request.offset < 0
  )
    throw new Error('INVALID_INPUT')
  const input = healthInputs[request.operation].parse(request.input)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if ('cursor' in input && input.cursor) throw new Error('INVALID_INPUT')
  const namespace = () => {
      assert()
      return assertKnowledgeConnection(connection)
    },
    base = {
      connection,
      vaultId,
      actor: request.actor,
      assertNamespace: namespace,
      createAccess: () => {
        assert()
        return access
      }
    },
    chat = createRegisteredChatRead(connection, assert, (id) => {
      assert()
      if (id !== vaultId) throw new Error('WRONG_VAULT')
    }),
    traces = createRegisteredPersistentTraceReader(connection, vaultId, access, chat, assert, (retention) => {
      if (retention.actor !== request.actor) throw new Error('TRACE_OWNER_ENDED')
      assertEvaluationTraceOwnerIn(base, retention)
    })
  let nextOffset: number | null = null
  const pages = new Map<string, string>(),
    bindPage = (channel: string, digest: string) => {
      const previous = pages.get(channel)
      if (previous !== undefined && previous !== digest) throw new Error('STALE_INPUT')
      pages.set(channel, digest)
    }
  const runtime: EvaluationDetailReadRuntime = {
    ...base,
    readTrace: traces.readTrace,
    pagination: {
      pageStart: (channel, digest) => {
        assert()
        bindPage(channel, digest)
        return request.offset
      },
      nextPage: (channel, digest, window) => {
        assert()
        bindPage(channel, digest)
        nextOffset = window.offset + window.pageSize < window.total ? window.offset + window.pageSize : null
        return nextOffset === null ? null : 'registered-next-page'
      }
    }
  }
  try {
    const captured = await readRegisteredAsyncSnapshot(connection, assert, async () => {
        switch (request.operation) {
          case 'evaluationDetail':
            return readEvaluationDetailIn(runtime, healthInputs.evaluationDetail.parse(input))
          case 'readEvaluationBreakdown':
            return readEvaluationBreakdownIn(runtime, input)
          case 'readEvaluationCost':
            return readEvaluationCostIn(runtime, input)
          case 'listEvaluationDefinitions':
            return listEvaluationDefinitionsIn(runtime, input)
          default:
            throw new Error('INVALID_INPUT')
        }
      }),
      snapshot = payloadHash(
        JSON.stringify([
          captured.changeStamp,
          access.policyStamp().epoch,
          request.operation,
          request.actor,
          input,
          [...pages].sort(([left], [right]) => left.localeCompare(right))
        ])
      )
    if (request.expectedSnapshot && request.expectedSnapshot !== snapshot) throw new Error('STALE_INPUT')
    const domain: RegisteredDomainResult = { operation: request.operation, value: captured.value, snapshot, nextOffset }
    if (Buffer.byteLength(JSON.stringify(domain)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
    return { domain, stamp: payloadHash(JSON.stringify(domain)) }
  } catch (cause) {
    if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
    if (cause instanceof StaleInputError) throw new Error('STALE_INPUT', { cause })
    const code = cause instanceof Error ? cause.message : ''
    if (code === 'EVALUATION_EXECUTION_UNCONFIRMED') throw new Error('RESTRICTED', { cause })
    if (/^EVALUATION_.*_(?:CHANGED|BINDING_INVALID)$/.test(code)) throw new Error('STALE_INPUT', { cause })
    throw cause
  }
}
