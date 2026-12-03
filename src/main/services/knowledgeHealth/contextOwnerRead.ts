import type Database from 'better-sqlite3'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { readQuery } from '../../db/readQuery'
import type { KnowledgeContextOwner } from './accessPolicyTypes'

/** Current context identity only, not a source/purpose/sink grant. Keep the
 * existing tombstone-first project rule shared by native and web artifacts. */
export function readKnowledgeContextOwnerIn(
  connection: Database.Database,
  id: string | null,
  readConversation: (id: string) => { incognito: boolean; projectId: string | null } | undefined
): KnowledgeContextOwner | null {
  assertKnowledgeConnection(connection)
  if (!id) return null
  const conversation = readConversation(id)
  if (conversation) {
    if (
      conversation.projectId &&
      !readQuery(connection, 'SELECT 1 FROM chat_projects WHERE id=? AND deleted_at IS NULL').get(conversation.projectId)
    )
      return null
    return { incognito: Number(conversation.incognito), project_id: conversation.projectId }
  }
  return readQuery(connection, 'SELECT 1 FROM decisions WHERE id=? AND deleted_at IS NULL').get(id)
    ? { incognito: 0, project_id: null }
    : null
}
