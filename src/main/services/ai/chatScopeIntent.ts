import type Database from 'better-sqlite3'
import { z } from 'zod'
import { ChatScopeSchema, type ChatScope } from '@shared/schemas'
import type { SourceRef } from '@shared/ragCore'

/** Persisted selection data, never a permission or a serialized read grant. */
export const RetrievalScopeIntentSchema = z.discriminatedUnion('mode', [
  z.strictObject({ version: z.literal(1), mode: z.literal('explicit'), origin: z.enum(['request', 'legacy']), selection: ChatScopeSchema }),
  z.strictObject({ version: z.literal(1), mode: z.literal('default'), origin: z.enum(['project_default', 'legacy']) })
])
export type RetrievalScopeIntent = z.infer<typeof RetrievalScopeIntentSchema>
export interface ResolvedChatScope {
  intent: RetrievalScopeIntent
  scope: ChatScope
  resolvedFrom: 'request' | 'retained' | 'legacy' | 'project_default'
}
function metadata(raw: string | null): Record<string, unknown> {
  if (raw === null) return {}
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CONVERSATION_METADATA_INVALID')
  return value as Record<string, unknown>
}
export function resolveChatScopeIntent(
  connection: Database.Database,
  input: { conversationId: string | null; projectId: string | null; requestedScope?: ChatScope }
): ResolvedChatScope {
  const previous = input.conversationId
    ? (connection.prepare('SELECT scope,meta,project_id FROM conversations WHERE id=? AND deleted_at IS NULL').get(input.conversationId) as
        { scope: string; meta: string | null; project_id: string | null } | undefined)
    : undefined
  if (input.conversationId && !previous) throw new Error('SCOPE_CONTEXT_UNAVAILABLE')
  const projectId = previous ? previous.project_id : input.projectId
  const project = projectId
    ? (connection.prepare('SELECT library_scope FROM chat_projects WHERE id=? AND deleted_at IS NULL').get(projectId) as
        { library_scope: string } | undefined)
    : undefined
  if (projectId && !project) throw new Error('SCOPE_CONTEXT_UNAVAILABLE')
  const defaults = ChatScopeSchema.parse({ type: project?.library_scope ?? 'all' })
  if (input.requestedScope !== undefined) {
    const selection = ChatScopeSchema.parse(input.requestedScope)
    return { intent: { version: 1, mode: 'explicit', origin: 'request', selection }, scope: selection, resolvedFrom: 'request' }
  }
  if (previous) {
    const legacy = ChatScopeSchema.parse(JSON.parse(previous.scope))
    const meta = metadata(previous.meta),
      raw = meta.retrievalScopeIntent
    if (raw !== undefined) {
      const parsed = RetrievalScopeIntentSchema.safeParse(raw)
      if (parsed.success)
        return { intent: parsed.data, scope: parsed.data.mode === 'explicit' ? parsed.data.selection : defaults, resolvedFrom: 'retained' }
      if (legacy.type === 'all') throw new Error('RETRIEVAL_SCOPE_INTENT_INVALID')
    }
    if (legacy.type !== 'all')
      return { intent: { version: 1, mode: 'explicit', origin: 'legacy', selection: legacy }, scope: legacy, resolvedFrom: 'legacy' }
    return { intent: { version: 1, mode: 'default', origin: 'legacy' }, scope: defaults, resolvedFrom: 'legacy' }
  }
  return { intent: { version: 1, mode: 'default', origin: 'project_default' }, scope: defaults, resolvedFrom: 'project_default' }
}
export function storeChatScopeIntent(connection: Database.Database, conversationId: string, resolved: ResolvedChatScope): void {
  const intent = RetrievalScopeIntentSchema.parse(resolved.intent),
    scope = ChatScopeSchema.parse(resolved.scope)
  const row = connection.prepare('SELECT meta FROM conversations WHERE id=? AND deleted_at IS NULL').get(conversationId) as
    { meta: string | null } | undefined
  if (!row) throw new Error('SCOPE_CONTEXT_UNAVAILABLE')
  connection
    .prepare('UPDATE conversations SET scope=?,meta=? WHERE id=?')
    .run(JSON.stringify(scope), JSON.stringify({ ...metadata(row.meta), retrievalScopeIntent: intent }), conversationId)
}
export function intentHardScope(intent: RetrievalScopeIntent, vaultId: string): SourceRef[] | null {
  if (intent.mode === 'default' || intent.selection.type === 'all') return null
  if (intent.selection.type === 'none') return []
  return [
    ...intent.selection.notes.map((entityId) => ({ vaultId, entityType: 'note' as const, entityId })),
    ...intent.selection.sources.map((entityId) => ({ vaultId, entityType: 'source' as const, entityId }))
  ]
}
