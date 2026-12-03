import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { SourceRefSchema, PurposeSchema, SinkSchema, type AuthorizationContext, type SourceRef } from '@shared/ragCore'
import type { RootPayloadScope } from '../../db/derivedPayloads'
import type { JobExecutionLease } from '../jobExecutionAuthority'
import type { EvaluationCellLease } from './evaluationExecution'

export const AccessRequestSchema = z.strictObject({
  rootRef: SourceRefSchema,
  purpose: PurposeSchema,
  sink: SinkSchema,
  conversationId: z.string().min(1).max(64).nullable().default(null)
})
export type AccessRequest = z.input<typeof AccessRequestSchema>
export type PolicyStamp = Readonly<{ epoch: number; connectionId: string }>
export type KnowledgeContextOwner = { incognito: number; project_id: string | null }
export interface VisibleRootMetadata {
  rootRef: SourceRef
  title: string
  aiExcluded: boolean
  private: boolean
}
export interface NativeExportGrant {
  readonly token: string
}
export type NativeExportBinding = { connection: Database.Database; vaultId: string; root: SourceRef; epoch: number; expiresAt: number }

export interface KnowledgeAccess {
  authorize(input: AccessRequest, expected?: PolicyStamp): AuthorizationContext
  storedReadScope(input: AccessRequest, revisionId: string): RootPayloadScope | null
  storedEvidenceReadScope(input: AccessRequest, evidenceId: string): RootPayloadScope | null
  authorizeQuery(
    sink: AuthorizationContext['sink'],
    conversationId: string | null,
    expected?: PolicyStamp
  ): { allowed: boolean; reasonCode: string; policy: PolicyStamp }
  /** Observation only; never a queue-owned send capability. */
  inspectGenerationQuery(
    sink: AuthorizationContext['sink'],
    conversationId: string | null
  ): { allowed: boolean; reasonCode: string; policy: PolicyStamp }
  authorizeWorkGenerationQuery(
    sink: AuthorizationContext['sink'],
    conversationId: string | null,
    lease: JobExecutionLease,
    expected?: PolicyStamp
  ): { allowed: boolean; reasonCode: string; policy: PolicyStamp }
  authorizeEvaluationGenerationQuery(
    sink: AuthorizationContext['sink'],
    conversationId: string | null,
    lease: EvaluationCellLease,
    expected?: PolicyStamp
  ): { allowed: boolean; reasonCode: string; policy: PolicyStamp }
  visibleMetadata(root: SourceRef, conversationId?: string | null): VisibleRootMetadata | null
  listMetadata(conversationId?: string | null): { items: VisibleRootMetadata[]; count: number }
  policyStamp(): PolicyStamp
}

/** Exact credential-free endpoint identity. */
export function endpointIdentity(baseUrl: string): string {
  const url = new URL(baseUrl)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('UNSAFE_PROVIDER_ENDPOINT')
  return createHash('sha256').update(baseUrl).digest('hex')
}

/** Maps an actual grant; no caller-created DTO becomes read authority. */
export function authorizedPayloadScope(auth: AuthorizationContext): RootPayloadScope | null {
  if (
    auth.decision !== 'allowed' ||
    auth.retention.bodyStorage !== 'persistent' ||
    (auth.retention.expiresAt !== null && auth.retention.expiresAt <= Date.now()) ||
    !['note', 'source'].includes(auth.rootRef.entityType)
  )
    return null
  return {
    rootType: auth.rootRef.entityType as 'source' | 'note',
    rootId: auth.rootRef.entityId,
    lifecycle: JSON.stringify([auth.retention.class, auth.retention.grantRef, auth.retention.expiresAt])
  }
}
