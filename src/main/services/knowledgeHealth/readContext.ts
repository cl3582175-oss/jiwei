import type Database from 'better-sqlite3'
import type { SourceRef, HealthSourceRow } from '@shared/knowledgeHealth'
import type { SourceLocation } from '@shared/ragCore'
import type { KnowledgeAccess } from './access'
export interface HealthReadContext {
  connection: Database.Database
  vaultId: string
  access: Pick<KnowledgeAccess, 'visibleMetadata' | 'listMetadata' | 'policyStamp' | 'storedReadScope'>
  privateClass?: (ref: SourceRef, conversationId?: string) => HealthSourceRow['privacy']
  issueLocation?: (ref: SourceRef, payloadId: string, conversationId?: string) => SourceLocation | null
}
export const rootKey = (ref: SourceRef) => JSON.stringify([ref.vaultId, ref.entityType, ref.entityId])
export function visibleReadRoot(context: HealthReadContext, ref: SourceRef, conversationId?: string) {
  if (ref.vaultId !== context.vaultId) throw new Error('WRONG_VAULT')
  const visible = context.access.visibleMetadata(ref, conversationId)
  if (!visible || (visible.private && !conversationId)) throw new Error('RESTRICTED')
  return { ...context, visible }
}
