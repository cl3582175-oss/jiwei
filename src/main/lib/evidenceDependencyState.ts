import * as Y from 'yjs'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'

const FIELD = 'evidenceDependencyGraphs'

export function evidenceDependencyGraphsIn(doc: Y.Doc): EvidenceDependencyGraph[] {
  return doc
    .getArray<string>(FIELD)
    .toArray()
    .map((value) => EvidenceDependencyGraphSchema.parse(JSON.parse(value)))
}

/** Content-free provenance follows the document through compaction and full
 * replacement. Proposal metadata independently retains the same graph. */
export function evidenceDependencyGraphs(state: Uint8Array): EvidenceDependencyGraph[] {
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, state)
    return evidenceDependencyGraphsIn(doc)
  } finally {
    doc.destroy()
  }
}

export function addEvidenceDependencyGraphs(state: Uint8Array, graphs: readonly EvidenceDependencyGraph[]): Uint8Array | null {
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, state)
    const before = Y.encodeStateVector(doc),
      values = doc.getArray<string>(FIELD),
      known = new Set(values.toArray()),
      extra = graphs.map((graph) => JSON.stringify(EvidenceDependencyGraphSchema.parse(graph))).filter((value) => !known.has(value))
    if (!extra.length) return null
    values.push([...new Set(extra)])
    return Y.encodeStateAsUpdate(doc, before)
  } finally {
    doc.destroy()
  }
}

export function retainEvidenceDependencyGraphs(previous: Uint8Array, next: Uint8Array): Uint8Array {
  const update = addEvidenceDependencyGraphs(next, evidenceDependencyGraphs(previous))
  return update ? Y.mergeUpdates([next, update]) : next
}
