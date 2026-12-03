import type { DocJSON, Segment } from '@shared/types'
import type { DerivedBlock, EmbedsData } from '../lib/derive'

/** Main-only captured native data. These are not SourceIRs, DB revision IDs or grants. */
export const NATIVE_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024
export const NATIVE_SNAPSHOT_MAX_UNITS = 100_000
export class NativeSnapshotLimitError extends Error {
  readonly code = 'NATIVE_SNAPSHOT_RESOURCE_LIMIT'
  constructor() {
    super('NATIVE_SNAPSHOT_RESOURCE_LIMIT')
  }
}
export interface NativeSnapshotCoverage {
  capturedUnits: number
  text: 'extracted_text_complete' | 'native_state_complete' | 'annotation_body_complete'
  original: 'unknown'
  precision: 'native_unit' | 'unknown'
  pending: boolean
}
interface CapturedNativeBase {
  textSnapshotHash: string
  originalHash: string | null
  nativeStateHash: string | null
  bytes: number
  coverage: NativeSnapshotCoverage
  /** User-authored comments captured separately from original source/note text. */
  annotations: CapturedAnnotationText[]
}
export interface CapturedAnnotationText {
  id: string
  motivation: string
  body: string
  updatedAt: number
}
export interface CapturedSourceText extends CapturedNativeBase {
  kind: 'source'
  sourceId: string
  /** Captured pointer only; bytes are verified by the asset owner at use. */
  originalAssetId: string | null
  provenance: 'captured_current_legacy'
  segments: Segment[]
  aliases: { oldId: string; newId: string }[]
}
export interface CapturedNoteText extends CapturedNativeBase {
  kind: 'note'
  noteId: string
  provenance: 'captured_native_state'
  doc: DocJSON
  embeds: EmbedsData
  blocks: DerivedBlock[]
  recognizedTexts: { assetId: string; text: string }[]
}
export type CapturedNativeText = CapturedSourceText | CapturedNoteText
