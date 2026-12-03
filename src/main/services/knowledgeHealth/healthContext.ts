import type { VisibleRootMetadata, KnowledgeAccess } from './access'
import type { HealthReadContext } from './readContext'
import { readDerivedPayload } from '../../db/derivedPayloads'
import { SourceLocationSchema } from '@shared/ragCore'
import { authorizedPayloadScope } from './access'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { HealthOutputs, HealthResult, HealthErrorCode, SourceRef } from '@shared/knowledgeHealth'
import { getSqlite } from '../../db'
import { registeredVaultId } from '../vaultIdentity'
import { createKnowledgeAccess } from './access'
import { logHealthFailure } from './diagnosticLog'

export function healthContext(): HealthReadContext & { access: KnowledgeAccess } {
  const connection = getSqlite()
  const vaultId = registeredVaultId(connection)
  if (!vaultId) throw new Error('VAULT_UNAVAILABLE')
  const access = createKnowledgeAccess(connection, vaultId)
  return {
    connection,
    vaultId,
    access,
    privateClass: (ref, conversationId) =>
      access.authorize({ rootRef: ref, purpose: 'metadata', sink: { type: 'local' }, conversationId: conversationId ?? null })
        .sourceClass === 'ephemeral'
        ? 'ephemeral'
        : 'private_attachment',
    issueLocation: (ref, payloadId, conversationId) => {
      const scope = authorizedPayloadScope(
        access.authorize({ rootRef: ref, purpose: 'metadata', sink: { type: 'local' }, conversationId: conversationId ?? null })
      )
      const bytes = scope ? readDerivedPayload(connection, payloadId, scope) : null
      return bytes ? SourceLocationSchema.parse(JSON.parse(bytes.toString('utf8'))) : null
    }
  } satisfies HealthReadContext
}
export function visibleRoot(ref: SourceRef, conversationId?: string): ReturnType<typeof healthContext> & { visible: VisibleRootMetadata } {
  const context = healthContext()
  if (ref.vaultId !== context.vaultId) throw new Error('WRONG_VAULT')
  const visible = context.access.visibleMetadata(ref, conversationId)
  if (!visible || (visible.private && !conversationId)) throw new Error('RESTRICTED')
  return { ...context, visible }
}
const safeCodes = new Set<HealthErrorCode>([
  'INVALID_INPUT',
  'RESOURCE_LIMIT',
  'NOT_FOUND',
  'RESTRICTED',
  'WRONG_VAULT',
  'READ_ONLY_SCOPE',
  'VAULT_UNAVAILABLE',
  'SCHEMA_INCOMPATIBLE',
  'READ_TIMEOUT',
  'READ_QUEUE_EXPIRED',
  'UNSUPPORTED',
  'STALE_PREVIEW',
  'CONFIRMATION_NOT_APPLIED',
  'DRAFT_CONFLICT',
  'GATE_BLOCKED',
  'GATE_UNCONFIGURED',
  'PERMISSION_CHANGED',
  'STALE_INPUT',
  'NO_PAYLOAD',
  'BUDGET_UNVERIFIABLE',
  'CANCELED'
])
export async function healthOperation<K extends keyof HealthOutputs>(
  name: K,
  raw: HealthInput<K>,
  run: (input: HealthInput<K>) => HealthOutputs[K] | Promise<HealthOutputs[K]>
): Promise<HealthResult<HealthOutputs[K]>> {
  const parsed = healthInputs[name].safeParse(raw)
  if (!parsed.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    // Individual operation parsing below preserves its exact discriminated input.
    return { ok: true, data: await run(raw) }
  } catch (error) {
    const code = error instanceof Error && safeCodes.has(error.message as HealthErrorCode) ? (error.message as HealthErrorCode) : 'INTERNAL'
    logHealthFailure(name, code, error)
    return { ok: false, error: { code, message: code, retryable: false } }
  }
}
export { rootKey } from './readContext'
