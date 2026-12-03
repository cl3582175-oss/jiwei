import type { PreviewTextRow } from '@shared/knowledgeHealth'
import { SourceLocationSchema, type SourceIR, type SourceLocation } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { readNativeArtifact } from '../parsers/nativeDocument'

type FieldLocation = Extract<SourceLocation, { kind: 'field' }>
type WordRow = { id: string; kind: string; location: FieldLocation; parts: string[]; lastCell: string | null; lastParagraph: string | null }

export function readNativeOriginalWord(
  ir: SourceIR,
  bytes: Buffer,
  revisionId: string
): { rows: PreviewTextRow[]; fieldRows: Record<string, string> } | null {
  if (ir.formatFamily !== 'document') return null
  const envelope = JSON.parse(bytes.toString('utf8'))
  if (envelope.format !== 'docx') return null
  if (payloadHash(bytes) !== ir.artifactHash) throw new Error('ARTIFACT_HASH_MISMATCH')
  const original = readNativeArtifact({
    version: envelope.version,
    format: 'docx',
    hash: ir.artifactHash,
    sourceHash: ir.snapshotHash,
    bytes
  })
  if (!['jiwei-document-structure', 'mammoth+jiwei-ooxml'].includes(original.engine.name)) return null

  const rows: WordRow[] = [],
    fieldRows: Record<string, string> = {},
    contexts = new Map<string, { row: WordRow | null; cell: string | null; paragraph: string | null }>()
  for (const node of original.nodes) {
    const parent = node.parent === null ? null : contexts.get(node.parent)
    if (parent === undefined || contexts.has(node.key)) throw new Error('ORIGINAL_WORD_STRUCTURE_INVALID')
    const location = SourceLocationSchema.parse({ ...node.location, revisionId })
    if (location.kind !== 'field' || location.validationStatus !== 'verified' || location.precision !== 'unit')
      throw new Error('ORIGINAL_WORD_LOCATION_INVALID')
    const paragraph = node.kind === 'paragraph' ? node.key : (parent?.paragraph ?? null)
    const cell = node.kind === 'cell' ? node.key : (parent?.cell ?? null)
    let row = parent?.row ?? null
    if (node.kind === 'row' || (!row && (node.kind === 'paragraph' || node.text !== null))) {
      row = {
        id: node.key,
        kind: node.document?.role === 'section_header' ? 'heading' : node.kind,
        location,
        parts: [],
        lastCell: null,
        lastParagraph: null
      }
      rows.push(row)
    }
    contexts.set(node.key, { row, cell, paragraph })
    if (!row) continue
    const fieldKey = JSON.stringify(location.fieldPath)
    if (fieldRows[fieldKey] !== undefined) throw new Error('ORIGINAL_WORD_FIELD_IDENTITY_AMBIGUOUS')
    fieldRows[fieldKey] = row.id
    if (!node.text || node.unavailable) continue
    if (row.parts.length) {
      if (cell !== row.lastCell) row.parts.push('\t')
      else if (paragraph !== row.lastParagraph) row.parts.push('\n')
    }
    row.parts.push(node.text)
    row.lastCell = cell
    row.lastParagraph = paragraph
  }
  return {
    rows: rows
      .map(({ id, kind, location, parts }) => ({ id, kind, location, text: parts.join('') }))
      .filter(({ text }) => text.trim().length > 0),
    fieldRows
  }
}
