import type { Memory } from '@shared/types'
import { EvidenceDependencyGraphSchema, INPUT_LINEAGE_PROTOCOL, type EvidenceDependencyGraph } from '@shared/ragCore'
import { getSqlite } from '../db'
import { historyEvidenceDependenciesReadable } from './ai/evidenceDependencies'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'

/** Local management keeps every memory. Only a complete, currently authorized
 * provenance graph can supply AI-derived text to another model request. */
export function memoryEvidenceGraph(
  memory: Pick<Memory, 'id' | 'origin' | 'evidence'>,
  conversationId: string | null = null
): EvidenceDependencyGraph | null {
  try {
    const stored = memory.evidence?.evidenceDependencies
    if (!stored && memory.origin === 'user')
      return EvidenceDependencyGraphSchema.parse({
        artifactRef: memory.id,
        dependencies: [],
        completeness: 'complete',
        inputProtocol: INPUT_LINEAGE_PROTOCOL
      })
    const graph = EvidenceDependencyGraphSchema.parse(stored),
      vaultId = memory.evidence?.vaultId,
      connection = getSqlite()
    if (!vaultId || graph.artifactRef !== memory.id) return null
    assertRegisteredKnowledgeConnection(connection, vaultId)
    return historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), conversationId ?? '', connection)
      ? graph
      : null
  } catch {
    return null
  }
}
