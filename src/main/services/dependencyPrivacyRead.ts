import type Database from 'better-sqlite3'
import type { EvidenceDependencyGraph, EvidenceRootRef } from '@shared/ragCore'
import { graphEvidenceRoots } from './ai/evidenceDependencyRead'

export interface EvidenceReadPolicy {
  directNoteAllowed(id: string, conversationId: string | null, connection: Database.Database): boolean
  directSourceAllowed(id: string, conversationId: string | null, connection: Database.Database): boolean
  privateAttachmentsOf(id: string, connection: Database.Database): string[]
  sourceEvidenceInputAllowed(connection: Database.Database, id: string): boolean
  noteEvidenceDependencyGraphs(connection: Database.Database, id: string): EvidenceDependencyGraph[]
  sourceEvidenceDependencyGraphs(connection: Database.Database, id: string): EvidenceDependencyGraph[]
  assertDependencyWebInputs(connection: Database.Database, graph: EvidenceDependencyGraph): void
  assertDependencyVault(connection: Database.Database, root: EvidenceRootRef): void
}

/** One traversal for both Main and attested readers. Ports represent actual
 * current owners, never a caller-created allow set or a retained permission. */
export function evidenceRootReadableIn(
  type: 'note' | 'source',
  id: string,
  conversationId: string | null,
  connection: Database.Database,
  policy: EvidenceReadPolicy
): boolean {
  try {
    const pending: { type: 'note' | 'source'; id: string }[] = [{ type, id }],
      visited = new Set<string>()
    while (pending.length) {
      const current = pending.pop()!,
        key = current.type + ':' + current.id
      if (visited.has(key)) continue
      if (
        visited.size >= 10000 ||
        !(current.type === 'note'
          ? policy.directNoteAllowed(current.id, conversationId, connection)
          : policy.directSourceAllowed(current.id, conversationId, connection))
      )
        return false
      visited.add(key)
      if (current.type === 'source' && !policy.sourceEvidenceInputAllowed(connection, current.id)) return false
      if (current.type === 'note')
        for (const id of policy.privateAttachmentsOf(current.id, connection)) pending.push({ type: 'source', id })
      const graphs =
        current.type === 'note'
          ? policy.noteEvidenceDependencyGraphs(connection, current.id)
          : policy.sourceEvidenceDependencyGraphs(connection, current.id)
      for (const graph of graphs) {
        policy.assertDependencyWebInputs(connection, graph)
        for (const root of graphEvidenceRoots(graph)) {
          policy.assertDependencyVault(connection, root)
          if (root.entityType !== 'note' && root.entityType !== 'source') return false
          pending.push({ type: root.entityType, id: root.entityId })
        }
      }
    }
    return true
  } catch {
    return false
  }
}
