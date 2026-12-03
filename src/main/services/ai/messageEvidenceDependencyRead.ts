import type Database from 'better-sqlite3'
import type { EvidenceDependencyGraph, EvidenceRootRef } from '@shared/ragCore'
import type { MessageRow } from './chatStorage'
import { currentInputGraph, dependencyEvidenceRoot } from './evidenceDependencyRead'
import { freeze } from './representationEncoding'

export interface MessageEvidenceDependencyReadRuntime {
  message(connection: Database.Database, id: string): Pick<MessageRow, 'role' | 'steps'> | undefined
  assertDependencyWebInputs(connection: Database.Database, graph: EvidenceDependencyGraph): void
  assertDependencyVault(connection: Database.Database, root: EvidenceRootRef): void
  canReadSource(id: string, conversationId: string, connection: Database.Database): boolean
  canUseNote(id: string, conversationId: string, connection: Database.Database): boolean
}

/** Stored provenance is reread through its actual owner. No Main singleton,
 * memory grant, producer or copied complete flag authorizes a retained input. */
export function createMessageEvidenceDependencyReader(runtime: MessageEvidenceDependencyReadRuntime) {
  function messageEvidenceDependencies(
    context: string | null,
    artifactRef?: string,
    connection?: Database.Database
  ): EvidenceDependencyGraph | null {
    try {
      const graph = currentInputGraph(JSON.parse(context ?? '{}').evidenceDependencies)
      if (artifactRef && graph.artifactRef !== artifactRef) return null
      if (connection && graph.completeness === 'complete') {
        // Earlier producers omitted opaque mail/MCP observations from otherwise
        // complete graphs. Resolve the actual stored step owner in this vault;
        // neither a copied context DTO nor current server/account permission can
        // certify the original authorship of those observations. This is a read
        // projection: local history and every known ancestor remain unchanged.
        const message = runtime.message(connection, graph.artifactRef)
        if (message?.role === 'assistant' && message.steps) {
          let steps: unknown
          try {
            steps = JSON.parse(message.steps)
          } catch {
            return freeze({ ...graph, completeness: 'legacy_unknown' })
          }
          if (
            !Array.isArray(steps) ||
            steps.some((step) => {
              if (!step || typeof step !== 'object' || typeof step.tool !== 'string') return true
              return (
                step.tool.startsWith('mcp_') ||
                (typeof step.server === 'string' && !!step.server) ||
                ((step.tool === 'mail_list' || step.tool === 'mail_read') && step.status !== 'denied')
              )
            })
          )
            return freeze({ ...graph, completeness: 'legacy_unknown' })
        }
      }
      return graph
    } catch {
      return null
    }
  }

  /** Explicit local copying is distinct from sending an unknown legacy reply to
   * AI. A local copy keeps unknown provenance and gains no reusable AI grant. */
  function historyEvidenceDependenciesReadable(
    context: string | null,
    conversationId: string,
    connection: Database.Database,
    explicitLocalSave = false
  ): boolean {
    try {
      const graph = messageEvidenceDependencies(context, undefined, connection)
      if (!graph) {
        // A genuinely graph-free legacy reply may still be copied locally as
        // unknown. A present but invalid graph is different: dropping it would
        // silently erase ancestors that this read could not reauthorize.
        const metadata = JSON.parse(context ?? '{}')
        return (
          explicitLocalSave &&
          !!metadata &&
          typeof metadata === 'object' &&
          !Array.isArray(metadata) &&
          !Object.hasOwn(metadata, 'evidenceDependencies')
        )
      }
      if (
        !explicitLocalSave &&
        (graph.completeness !== 'complete' || graph.dependencies.some((dependency) => dependency.state !== 'valid'))
      )
        return false
      runtime.assertDependencyWebInputs(connection, graph)
      const roots = graph.dependencies.flatMap((dependency) => {
        const root = dependencyEvidenceRoot(dependency)
        return root ? [root] : []
      })
      for (const root of roots) {
        runtime.assertDependencyVault(connection, root)
        if (root.entityType === 'source') {
          if (!runtime.canReadSource(root.entityId, conversationId, connection)) return false
        } else if (root.entityType === 'note') {
          if (!runtime.canUseNote(root.entityId, conversationId, connection)) return false
        } else if (!explicitLocalSave) return false
      }
      return true
    } catch {
      return false
    }
  }
  return { messageEvidenceDependencies, historyEvidenceDependenciesReadable }
}
