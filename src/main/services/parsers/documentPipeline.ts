import { SourceIRResultSchema, SemanticUnitResultSchema } from '../../../shared/ragCore'
import { documentSourceIR } from './sourceIR'
import { deriveDocumentUnits } from './documentUnits'
import type { DocumentBinding } from './documentProtocol'
import { createNativeArtifact, nativeHash, readNativeArtifact, type NativeDocumentArtifact, type NativeNode } from './nativeDocument'

/** Preserve independent OOXML and Docling evidence. Text agreement is only a
 * suggested correspondence, never an invented page/shape anchor or continuation. */
export function combineOfficeDocumentArtifacts(
  source: Uint8Array,
  original: NativeDocumentArtifact,
  layout: NativeDocumentArtifact
): NativeDocumentArtifact {
  if (
    !['docx', 'pptx'].includes(original.format) ||
    layout.format !== original.format ||
    original.sourceHash !== nativeHash(source) ||
    layout.sourceHash !== original.sourceHash
  )
    throw new Error('DOCUMENT_PIPELINE_IDENTITY_MISMATCH')
  const native = readNativeArtifact(original),
    docling = readNativeArtifact(layout)
  if (native.engine.name !== 'jiwei-document-structure' || docling.engine.name !== 'docling')
    throw new Error('DOCUMENT_PIPELINE_ENGINE_MISMATCH')
  const prefix = (nodes: NativeNode[], name: string): NativeNode[] =>
    nodes.map((node) => ({
      ...node,
      key: name + node.key,
      parent: node.parent === null ? null : name + node.parent,
      document: node.document
        ? { ...node.document, links: node.document.links.map((link) => ({ ...link, target: name + link.target })) }
        : undefined
    }))
  const nodes = prefix(native.nodes, 'native:'),
    additional = prefix(docling.nodes, 'docling:')
  const index = new Map<string, NativeNode[]>()
  for (const node of nodes)
    if (node.text?.trim()) {
      const matches = index.get(node.text) ?? []
      matches.push(node)
      index.set(node.text, matches)
    }
  for (const node of additional) {
    node.issues = [...node.issues, 'DOCUMENT_CROSS_ENGINE_CORRESPONDENCE_UNVERIFIED']
    const matches = node.text ? index.get(node.text) : undefined
    if (matches?.length === 1 && node.document)
      node.document.links.push({ target: matches[0].key, type: 'refers_to', validationState: 'suggested' })
  }
  return createNativeArtifact(
    original.format,
    source,
    { name: 'jiwei-document-structure', version: 'structure-v1' },
    [...nodes, ...additional],
    {
      pipeline: 'ooxml-and-docling-v1',
      correspondence: 'text-agreement-is-suggested-only',
      artifacts: [
        { engine: native.engine, hash: original.hash, bytes: original.bytes },
        { engine: docling.engine, hash: layout.hash, bytes: layout.bytes }
      ]
    }
  )
}

/** Called only inside the fixed controlled document entry. Complete structural
 * validation stays with the shared contracts and the existing artifact owners. */
export function buildDocumentResults(artifact: NativeDocumentArtifact, binding: DocumentBinding) {
  const ir = documentSourceIR(artifact, {
    rootRef: binding.rootRef,
    snapshotHash: binding.snapshotHash,
    parserProfileId: binding.parserProfileId,
    revisionId: binding.revisionId
  })
  const units = deriveDocumentUnits(ir),
    ranges = {
      processedSpans: ir.contentInventory.represented.spans,
      unprocessedSpans: [...ir.contentInventory.unavailable.spans, ...ir.contentInventory.unknown.spans]
    }
  return {
    sourceIR: SourceIRResultSchema.parse({
      ...binding,
      ...ranges,
      status: 'partial',
      data: ir,
      reasonCode: 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED'
    }),
    semanticUnits: SemanticUnitResultSchema.parse({
      ...binding,
      ...ranges,
      status: 'partial',
      data: units,
      reasonCode: 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED'
    })
  }
}
