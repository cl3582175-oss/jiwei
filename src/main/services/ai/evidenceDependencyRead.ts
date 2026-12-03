import type Database from 'better-sqlite3'
import * as Y from 'yjs'
import { v7 as uuidv7 } from 'uuid'
import {
  EvidenceDependencyGraphSchema,
  INPUT_LINEAGE_PROTOCOL,
  type Dependency,
  type EvidenceDependencyGraph,
  type EvidenceRootRef
} from '@shared/ragCore'
import { evidenceDependencyGraphs, evidenceDependencyGraphsIn } from '../../lib/evidenceDependencyState'
import { attachmentOriginsIn } from '../../lib/attachmentOrigins'
import { readQuery } from '../../db/readQuery'
import { payloadHash } from '../../db/derivedPayloads'
import { readOpenedNoteState } from '../noteStoredState'
import { freeze } from './representationEncoding'

/** These projections record provenance only. No request, queue, browser,
 * provider, live database or mutation owner is imported by a read consumer. */
/** Repeated ancestors retain distinct snapshots, grants and parent artifacts. */
export function uniqueDependencies(dependencies: Dependency[]): Dependency[] {
  return [
    ...new Map(
      dependencies.map((dependency) => [
        JSON.stringify([dependency.parent, dependency.purpose, dependency.authorizationContext, dependency.policyEpoch, dependency.state]),
        dependency
      ])
    ).values()
  ]
}

/** Older complete graphs omitted input facts. Reading never upgrades their
 * closure, rewrites stored bytes or grants permission to a copied graph. */
export function currentInputGraph(input: EvidenceDependencyGraph): EvidenceDependencyGraph {
  const graph = EvidenceDependencyGraphSchema.parse(input)
  return graph.inputProtocol === INPUT_LINEAGE_PROTOCOL || graph.completeness !== 'complete'
    ? graph
    : { ...graph, completeness: 'legacy_unknown' }
}

// Remember only the absence of embedded provenance for exact document bytes.
const noteStatesWithoutProvenance = new Set<string>()
const MAX_REMEMBERED_NOTE_STATES = 1024

function smallNoteFingerprint(state: Uint8Array): string | null {
  return state.byteLength <= 8192 ? payloadHash(state) : null
}

export function noteEvidenceDependencyGraphs(connection: Database.Database, noteId: string): EvidenceDependencyGraph[] {
  const state = readOpenedNoteState(connection, noteId),
    fingerprint = smallNoteFingerprint(state)
  const graphs = fingerprint && noteStatesWithoutProvenance.has(fingerprint) ? [] : evidenceDependencyGraphs(state)
  return appendProposalDependencyGraphs(connection, noteId, graphs)
}

/** Attachment origins and document evidence describe the same original note
 * snapshot. Proposals and access decisions always use live database state. */
export function readNoteInputProvenance(connection: Database.Database, noteId: string) {
  const state = readOpenedNoteState(connection, noteId),
    fingerprint = smallNoteFingerprint(state)
  if (fingerprint && noteStatesWithoutProvenance.has(fingerprint))
    return { origins: [], graphs: appendProposalDependencyGraphs(connection, noteId, []) }
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, state)
    const origins = attachmentOriginsIn(doc),
      graphs = evidenceDependencyGraphsIn(doc)
    if (fingerprint && !origins.length && !graphs.length) {
      if (noteStatesWithoutProvenance.size >= MAX_REMEMBERED_NOTE_STATES)
        noteStatesWithoutProvenance.delete(noteStatesWithoutProvenance.values().next().value!)
      noteStatesWithoutProvenance.add(fingerprint)
    }
    return { origins, graphs: appendProposalDependencyGraphs(connection, noteId, graphs) }
  } finally {
    doc.destroy()
  }
}

function appendProposalDependencyGraphs(connection: Database.Database, noteId: string, graphs: EvidenceDependencyGraph[]) {
  for (const row of readQuery(connection, 'SELECT id,model,ops FROM proposals WHERE note_id=?').all(noteId) as {
    id: string
    model: string | null
    ops: string
  }[]) {
    const value = JSON.parse(row.ops).evidenceDependencies
    if (value !== undefined) graphs.push(EvidenceDependencyGraphSchema.parse(value))
    else if (row.model?.startsWith('MCP · '))
      // A retained external proposal without receipts never becomes an original.
      graphs.push(EvidenceDependencyGraphSchema.parse({ artifactRef: row.id, dependencies: [], completeness: 'legacy_unknown' }))
  }
  return [...new Map(graphs.map((graph) => [JSON.stringify(graph), currentInputGraph(graph)])).values()]
}

export function dependencyEvidenceRoot(dependency: Dependency): EvidenceRootRef | null {
  return dependency.parent.type === 'snapshot' || dependency.parent.type === 'root_metadata'
    ? dependency.parent.rootRef
    : dependency.parent.type === 'evidence'
      ? dependency.parent.identity.rootRef
      : null
}

export function deriveEvidenceDependencies(artifactRef: string, input: EvidenceDependencyGraph): EvidenceDependencyGraph {
  const parent = currentInputGraph(input)
  if (parent.artifactRef === artifactRef) return parent
  return EvidenceDependencyGraphSchema.parse({
    artifactRef,
    completeness: parent.completeness,
    ...(parent.inputProtocol ? { inputProtocol: parent.inputProtocol } : {}),
    dependencies: uniqueDependencies([
      ...parent.dependencies.map((dependency) => ({ ...dependency, id: uuidv7(), artifactRef })),
      {
        id: uuidv7(),
        artifactRef,
        parent: { type: 'artifact', artifactRef: parent.artifactRef },
        purpose: 'persistence',
        authorizationContext: null,
        policyEpoch: null,
        state: 'valid'
      }
    ])
  })
}

/** Combining provenance facts issues no owned graph or live mutation grant. */
export function mergeEvidenceDependencies(
  artifactRef: string,
  parents: readonly (EvidenceDependencyGraph | null)[]
): EvidenceDependencyGraph {
  const current = parents.map((parent) => (parent ? currentInputGraph(parent) : null))
  return freeze(
    EvidenceDependencyGraphSchema.parse({
      artifactRef,
      inputProtocol: INPUT_LINEAGE_PROTOCOL,
      completeness: current.every((parent) => parent?.completeness === 'complete') ? 'complete' : 'legacy_unknown',
      dependencies: uniqueDependencies(
        current.flatMap((parent) => (parent ? deriveEvidenceDependencies(artifactRef, parent).dependencies : []))
      )
    })
  )
}

export function graphEvidenceRoots(graph: EvidenceDependencyGraph): EvidenceRootRef[] {
  const actual = currentInputGraph(graph)
  if (actual.completeness !== 'complete' || actual.dependencies.some((dependency) => dependency.state !== 'valid'))
    throw new Error('EVIDENCE_DEPENDENCY_UNKNOWN')
  return actual.dependencies.flatMap((dependency) => {
    const root = dependencyEvidenceRoot(dependency)
    return root ? [root] : []
  })
}
