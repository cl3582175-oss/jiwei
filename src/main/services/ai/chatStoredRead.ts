import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { eq } from 'drizzle-orm'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { conversations, messages } from '../../db/schema'
import { CHAT_MEMORY_ONLY_RETENTION, parseChatObject } from './chatMetadata'

type ConversationRow = typeof conversations.$inferSelect
type MessageRow = typeof messages.$inferSelect

/** Shared disk visibility. Main checks its actual live/ended owners first;
 * an isolated reader never reconstructs those owners from a stored envelope. */
export function visibleStoredConversation(disk: ConversationRow): ConversationRow | undefined {
  if (disk.deletedAt !== null) return undefined
  try {
    if (parseChatObject(disk.meta).chatRetention === CHAT_MEMORY_ONLY_RETENTION) return undefined
  } catch {
    // Preserve legacy metadata for the owning validators to reject.
  }
  return disk
}

export function readStoredConversation(connection: Database.Database, id: string): ConversationRow | undefined {
  assertKnowledgeConnection(connection)
  const row = drizzle(connection).select().from(conversations).where(eq(conversations.id, id)).get()
  return row ? visibleStoredConversation(row) : undefined
}

export function readStoredMessageContexts(connection: Database.Database, conversationId: string): (string | null)[] {
  assertKnowledgeConnection(connection)
  if (!readStoredConversation(connection, conversationId)) return []
  return drizzle(connection)
    .select({ context: messages.context })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .all()
    .map((row) => row.context)
}

/** The actual registered context policy must authorize before body columns are
 * read. Neither a message ID nor a retained context string is a grant. */
export function readStoredPublicMessage(
  connection: Database.Database,
  id: string,
  contextReadable: (conversationId: string) => boolean
): MessageRow | undefined {
  assertKnowledgeConnection(connection)
  const db = drizzle(connection),
    header = db.select({ conversationId: messages.conversationId }).from(messages).where(eq(messages.id, id)).get()
  if (!header || !contextReadable(header.conversationId)) return undefined
  return db.select().from(messages).where(eq(messages.id, id)).get()
}

/** The trace/governance metadata paths require identities and provenance, not
 * answer/reasoning/steps columns, before their independent scoped body checks. */
export function readStoredPublicMessageMetadata(
  connection: Database.Database,
  id: string,
  contextReadable: (conversationId: string) => boolean
) {
  assertKnowledgeConnection(connection)
  const db = drizzle(connection),
    header = db.select({ conversationId: messages.conversationId }).from(messages).where(eq(messages.id, id)).get()
  if (!header || !contextReadable(header.conversationId)) return undefined
  return db
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      role: messages.role,
      context: messages.context,
      citations: messages.citations
    })
    .from(messages)
    .where(eq(messages.id, id))
    .get()
}
