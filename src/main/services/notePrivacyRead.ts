import { readQuery } from '../db/readQuery'
import type Database from 'better-sqlite3'
import { readNoteInputProvenance, dependencyEvidenceRoot } from './ai/evidenceDependencyRead'
import { sourceEvidenceDependencyGraphsIn, type SourceEvidenceNamespaceCheck } from './sourceEvidenceRead'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'

/** 文档与提案的来源记录都保留；删除来源不意味着派生内容变成公开。 */
export function attachmentSourcesOf(
  noteId: string,
  connection: Database.Database,
  assertNamespace?: SourceEvidenceNamespaceCheck
): string[] {
  return dependencySources('note', noteId, connection, assertNamespace)
}
function dependencySources(
  type: 'note' | 'source',
  id: string,
  connection: Database.Database,
  assertNamespace: SourceEvidenceNamespaceCheck = (vaultId) => assertRegisteredKnowledgeConnection(connection, vaultId)
): string[] {
  const pending: { type: 'note' | 'source'; id: string }[] = [{ type, id }],
    visited = new Set<string>(),
    ids = new Set<string>()
  while (pending.length) {
    const current = pending.pop()!,
      key = current.type + ':' + current.id
    if (visited.has(key)) continue
    if (visited.size >= 10000) throw new Error('EVIDENCE_DEPENDENCY_RESOURCE_LIMIT')
    visited.add(key)
    if (current.type === 'source') ids.add(current.id)
    const note = current.type === 'note' ? readNoteInputProvenance(connection, current.id) : null
    if (note) {
      const proposals = readQuery(
        connection,
        `SELECT DISTINCT j.value AS id FROM proposals p,
      json_each(CASE WHEN json_valid(p.ops) THEN json_extract(p.ops,'$.attachmentSourceIds') END) j
      WHERE p.note_id=? AND typeof(j.value)='text'`
      ).all(current.id) as { id: string }[]
      for (const id of [...note.origins, ...proposals.map((row) => row.id)]) {
        ids.add(id)
        pending.push({ type: 'source', id })
      }
    }
    const graphs = note?.graphs ?? sourceEvidenceDependencyGraphsIn(connection, current.id, assertNamespace)
    for (const graph of graphs)
      for (const dependency of graph.dependencies) {
        const root = dependencyEvidenceRoot(dependency)
        if (root?.entityType === 'note' || root?.entityType === 'source') pending.push({ type: root.entityType, id: root.entityId })
      }
  }
  return [...ids]
}

/** 笔记现在因哪些未归档附件而受限（空数组 = 没有附件限制）。 */
export function privateAttachmentsOf(
  noteId: string,
  connection: Database.Database,
  assertNamespace?: SourceEvidenceNamespaceCheck
): string[] {
  return privateSources(attachmentSourcesOf(noteId, connection, assertNamespace), connection)
}
export function privateSourceAncestorsOf(
  sourceId: string,
  connection: Database.Database,
  assertNamespace?: SourceEvidenceNamespaceCheck
): string[] {
  return privateSources(
    dependencySources('source', sourceId, connection, assertNamespace).filter((id) => id !== sourceId),
    connection
  )
}
function privateSources(ids: string[], connection: Database.Database): string[] {
  const lookup = readQuery(connection, 'SELECT space FROM sources WHERE id=?')
  const released = readQuery(connection, 'SELECT 1 FROM released_attachments WHERE source_id=?')
  return ids.filter((id) => {
    const source = lookup.get(id) as { space: string } | undefined
    return source ? source.space === 'attachment' : !released.get(id)
  })
}
