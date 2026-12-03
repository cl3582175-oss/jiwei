import type { OriginalTableReading } from '@shared/knowledgeHealth'
import { SourceLocationSchema, type SourceIR } from '@shared/ragCore'
import { originalTableRowId } from '@shared/originalTable'
import { decodeSourceText } from '@shared/sourceText'
import { readNativeArtifact } from '../parsers/nativeDocument'
import { payloadHash } from '../../db/derivedPayloads'

/** Consumes the actual immutable parser artifact after its snapshot read. The
 * caller must still verify the original asset before exposing these facts. No
 * correction, formula execution, ZIP parsing, download or source write occurs. */
export function readNativeOriginalTable(ir: SourceIR, bytes: Buffer, revisionId: string): OriginalTableReading | null {
  if (ir.formatFamily !== 'table') return null
  if (payloadHash(bytes) !== ir.artifactHash) throw new Error('ARTIFACT_HASH_MISMATCH')
  const envelope = JSON.parse(bytes.toString('utf8'))
  if (envelope.format !== 'xlsx' && envelope.format !== 'csv') return null
  const original = readNativeArtifact({
    version: envelope.version,
    format: envelope.format,
    hash: ir.artifactHash,
    sourceHash: ir.snapshotHash,
    bytes
  })
  let csv: OriginalTableReading['csv']
  if (original.format === 'csv') {
    const raw = original.raw as { sourceBytes?: unknown; text?: unknown; dialect?: { value?: unknown; ambiguous?: unknown } }
    if (!(raw?.sourceBytes instanceof Uint8Array) || payloadHash(raw.sourceBytes) !== ir.snapshotHash)
      throw new Error('ORIGINAL_CSV_BYTES_UNVERIFIED')
    const decoded = decodeSourceText(raw.sourceBytes, { allowUtf16: true })
    if (raw.text !== decoded.text) throw new Error('ORIGINAL_CSV_TEXT_MISMATCH')
    csv = {
      encoding: decoded.encoding,
      encodingBasis: decoded.encodingBasis,
      encodingAmbiguity: decoded.encodingAmbiguity,
      delimiter: typeof raw.dialect?.value === 'string' && [',', ';', '\t'].includes(raw.dialect.value) ? raw.dialect.value : null,
      delimiterAmbiguity: typeof raw.dialect?.ambiguous === 'boolean' ? raw.dialect.ambiguous : null,
      originalText: decoded.text
    }
  }
  const locations = new Map<string, string[]>()
  for (const node of ir.nodes) {
    if (!node.cell) continue
    for (const span of node.nativeRefs) {
      const key = JSON.stringify(span.location),
        ids = locations.get(key) ?? []
      if (!ids.includes(node.id)) ids.push(node.id)
      locations.set(key, ids)
    }
  }
  const cells: OriginalTableReading['cells'] = [],
    unlocatedCells: OriginalTableReading['unlocatedCells'] = [],
    seen = new Set<string>()
  for (const node of original.nodes) {
    if (!node.cell) continue
    if (node.cell.textOverride !== undefined || node.cell.headerOverride !== undefined) throw new Error('ORIGINAL_CONTAINS_CORRECTION')
    if (node.location.kind !== 'sheet') {
      unlocatedCells.push({ key: node.key, text: node.text, value: node.cell, issues: node.issues })
      continue
    }
    const location = SourceLocationSchema.parse({ ...node.location, revisionId })
    if (location.kind !== 'sheet') throw new Error('INVALID_INPUT')
    const id = originalTableRowId(location)
    if (seen.has(id)) throw new Error('ORIGINAL_CELL_IDENTITY_AMBIGUOUS')
    seen.add(id)
    const ids = locations.get(JSON.stringify(location)) ?? []
    cells.push({
      id,
      location,
      boundUnitId: ids.length === 1 ? ids[0] : null,
      text: node.text,
      value: node.cell,
      issues: node.issues
    })
  }
  return {
    basis: 'original_native_structure',
    format: envelope.format,
    sourceSnapshotHash: ir.snapshotHash,
    artifactHash: ir.artifactHash,
    cells,
    unlocatedCells,
    ...(csv ? { csv } : {})
  }
}
