import type Database from 'better-sqlite3'
import type { DocNode } from '@shared/types'
import { DomainIdSchema, type SourceRef } from '@shared/ragCore'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash } from '../../db/derivedPayloads'
import { decodeNoteState } from '../../lib/noteStateCodec'
import { imageAssetId } from '../../lib/noteImageText'
import { readOpenedNoteState } from '../noteStoredState'
import { NATIVE_SNAPSHOT_MAX_BYTES, NATIVE_SNAPSHOT_MAX_UNITS, NativeSnapshotLimitError } from '../nativeReadSnapshot'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { StaleInputError, type OriginalProof } from './sourceInput'
import { NativeObservationProofSchema, type NativeObservationProof } from './nativeObservationProof'
export { NativeObservationProofSchema, type NativeObservationProof } from './nativeObservationProof'

const nativeSelectors = {
  'native-v1': 'native-v1',
  'recognition-v1': 'recognition-v1',
  'media-v1': 'media-v1',
  'subtitles-v1': 'subtitles-v1',
  'native-projection-v1': 'native-v1',
  'recognition-projection-v1': 'recognition-v1',
  'media-projection-v1': 'media-v1',
  'subtitles-projection-v1': 'subtitles-v1',
  'strategy-native-projection-v1': 'native-v1',
  'strategy-recognition-projection-v1': 'recognition-v1',
  'strategy-media-projection-v1': 'media-v1',
  'strategy-subtitles-projection-v1': 'subtitles-v1'
} as const
type InstalledNativeSelector = keyof typeof nativeSelectors
const retainedMediaKeywordPrefix = 'media-retained-keyword-v1:'
type RetainedMediaKeywordSelector = `${typeof retainedMediaKeywordPrefix}${string}`
export type NativeObservationSelector = InstalledNativeSelector | RetainedMediaKeywordSelector
export const NATIVE_OBSERVATION_SELECTORS = Object.keys(nativeSelectors) as InstalledNativeSelector[]
export const retainedMediaKeywordSelector = (recipeId: string): RetainedMediaKeywordSelector =>
  (retainedMediaKeywordPrefix + recipeId) as RetainedMediaKeywordSelector
export const nativeObservationBaseSelector = (value: string) => {
  if (value.startsWith(retainedMediaKeywordPrefix) && DomainIdSchema.safeParse(value.slice(retainedMediaKeywordPrefix.length)).success)
    return 'media-v1'
  return Object.hasOwn(nativeSelectors, value) ? nativeSelectors[value as InstalledNativeSelector] : null
}
export const isNativeObservationSelector = (value: string): value is NativeObservationSelector =>
  nativeObservationBaseSelector(value) !== null
export interface NativeAnnotationObservation {
  id: string
  targetType: 'note' | 'source'
  targetId: string
  selector: unknown
  motivation: 'highlighting' | 'commenting' | 'questioning' | 'bookmarking' | 'drawing'
  body: string | null
  color: string | null
  createdAt: number
  updatedAt: number
}
export interface NativeImageObservation {
  assetId: string
  text: string
  engine: string
  updatedAt: number
}
export interface NativeRecognitionObservation {
  sourceId: string
  page: number
  need: 'scan' | 'table' | 'figure'
  status: 'pending' | 'done' | 'failed' | 'skipped'
  engine: string | null
  text: string | null
  blocks: string | null
  inputFrame?: string | null
  error: string | null
  updatedAt: number
}
export interface NativeTranscriptObservation {
  id: string
  sourceId: string
  ordinal: number
  kind: string
  locator: string
  text: string
  heading: string
  hash: string
  createdAt: number
  updatedAt: number
}
export type NativeObservationSnapshot =
  | {
      kind: 'note'
      noteId: string
      state: Uint8Array
      supplements: { annotations: NativeAnnotationObservation[]; recognizedTexts: NativeImageObservation[] }
    }
  | {
      kind: 'recognition'
      sourceId: string
      observations: { annotations: NativeAnnotationObservation[]; pages: NativeRecognitionObservation[] }
    }
  | { kind: 'media'; sourceId: string; annotations: NativeAnnotationObservation[]; transcripts: NativeTranscriptObservation[] }
  | { kind: 'subtitles'; sourceId: string; annotations: NativeAnnotationObservation[] }
function revisionObservation(opened: OpenedRepresentationVault, root: SourceRef, revisionId: string) {
  assertKnowledgeConnection(opened.connection)
  if (root.vaultId !== opened.vaultId) throw new StaleInputError()
  const row = opened.connection
    .prepare(
      `SELECT p.engine,a.provenance FROM representation_revisions r
    JOIN parser_profiles p ON p.id=r.parser_profile_id LEFT JOIN parser_artifacts a ON a.revision_id=r.id AND a.availability='available'
    WHERE r.id=? AND r.root_type=? AND r.root_id=? AND r.availability='available'`
    )
    .get(revisionId, root.entityType, root.entityId) as { engine: string; provenance: string | null } | undefined
  if (!row) return { native: true, proof: null }
  if (row.engine !== 'jiwei-native-pipeline') return { native: false, proof: null }
  try {
    const parsed = NativeObservationProofSchema.safeParse(JSON.parse(row.provenance ?? '{}').nativeObservation)
    return { native: true, proof: parsed.success ? parsed.data : null }
  } catch {
    return { native: true, proof: null }
  }
}

/** Immutable parser provenance, never a permission/processing capability. */
export function readRevisionNativeObservation(opened: OpenedRepresentationVault, root: SourceRef, revisionId: string) {
  return revisionObservation(opened, root, revisionId).proof
}

/** Original bytes alone do not attest current OCR, annotations or linked image
 * caches. Old native revisions without a captured stamp require one rebuild. */
export function nativeObservationRevisionCurrent(opened: OpenedRepresentationVault, root: SourceRef, revisionId: string): boolean {
  const stored = revisionObservation(opened, root, revisionId)
  if (!stored.native) return true
  if (!stored.proof) return false
  const current = captureNativeObservationIntent(opened, root)
  return current.rootEpoch === stored.proof.rootEpoch && JSON.stringify(current.assets) === JSON.stringify(stored.proof.assets)
}
function epoch(db: Database.Database, type: string, id: string): number {
  const row = db.prepare('SELECT epoch FROM source_observation_epochs WHERE root_type=? AND root_id=?').get(type, id) as
    { epoch: number } | undefined
  return row?.epoch ?? 0
}
function noteBasis(db: Database.Database, noteId: string, maxBytes: number) {
  const cost = db
    .prepare(
      'SELECT COALESCE((SELECT length(state) FROM note_docs WHERE note_id=?),0)+COALESCE((SELECT sum(length("update")) FROM note_updates WHERE note_id=?),0) AS bytes'
    )
    .get(noteId, noteId) as { bytes: number }
  if (cost.bytes > maxBytes) throw new NativeSnapshotLimitError()
  const state = readOpenedNoteState(db, noteId)
  if (state.byteLength > maxBytes) throw new NativeSnapshotLimitError()
  const { doc } = decodeNoteState(state),
    images = new Set<string>(),
    pending = [{ node: doc as DocNode, depth: 0 }]
  let units = 0
  while (pending.length) {
    const { node, depth } = pending.pop()!
    if (++units > NATIVE_SNAPSHOT_MAX_UNITS || depth > 128) throw new NativeSnapshotLimitError()
    const image = imageAssetId(node)
    if (image) images.add(image)
    for (const child of node.content ?? []) pending.push({ node: child, depth: depth + 1 })
  }
  return { state, images: [...images].sort(), bytes: Math.max(cost.bytes, state.byteLength), units }
}

/** Enqueue stamp: no body persistence or cached permission. Permission is checked
 * by the existing intent owner before this bounded native dependency read. */
export function captureNativeObservationIntent(opened: OpenedRepresentationVault, root: SourceRef) {
  const db = opened.connection
  assertKnowledgeConnection(db)
  if (root.vaultId !== opened.vaultId) throw new StaleInputError()
  return db.transaction(() => ({
    rootEpoch: epoch(db, root.entityType, root.entityId),
    assets:
      root.entityType === 'note'
        ? noteBasis(db, root.entityId, NATIVE_SNAPSHOT_MAX_BYTES).images.map((id) => ({ id, epoch: epoch(db, 'asset', id) }))
        : []
  }))()
}

/** Actual opened-vault observations, not a permission or queue receipt. Body data
 * stays transient; only the metadata proof belongs in durable job state. */
export function captureNativeObservations(
  opened: OpenedRepresentationVault,
  original: OriginalProof,
  selector: NativeObservationSelector,
  maxBytes = NATIVE_SNAPSHOT_MAX_BYTES
) {
  original = structuredClone(original)
  const db = opened.connection,
    root = original.root
  assertKnowledgeConnection(db)
  if (root.vaultId !== opened.vaultId) throw new StaleInputError()
  const baseSelector = nativeObservationBaseSelector(selector)
  if (!baseSelector || (baseSelector === 'native-v1' ? root.entityType !== 'note' : root.entityType !== 'source'))
    throw new Error('NATIVE_INPUT_FAMILY_MISMATCH')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > NATIVE_SNAPSHOT_MAX_BYTES) throw new NativeSnapshotLimitError()
  return db.transaction(() => {
    const originalEpoch = db
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(root.entityType, root.entityId) as { epoch: number } | undefined
    if (originalEpoch?.epoch !== original.sourceEpoch) throw new StaleInputError()
    let bytes = 0,
      units = 0
    const reserve = (table: string, predicate: string, fields: string[], parameters: unknown[]) => {
      const cost = db
        .prepare(
          `SELECT count(*) AS units,COALESCE(sum(${fields.map((field) => `COALESCE(length(CAST(${field} AS BLOB)),0)`).join('+')}),0) AS bytes FROM ${table} WHERE ${predicate}`
        )
        .get(...parameters) as { units: number; bytes: number }
      bytes += cost.bytes
      units += cost.units
      if (bytes > maxBytes || units > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
    }
    const annotationWhere = 'target_type=? AND target_id=? AND deleted_at IS NULL',
      annotationArgs = [root.entityType, root.entityId]
    reserve(
      'annotations',
      annotationWhere,
      ['id', 'target_type', 'target_id', 'selector', 'motivation', 'body', 'color', 'created_at', 'updated_at'],
      annotationArgs
    )
    const annotations = db
      .prepare(
        `SELECT id,target_type AS targetType,target_id AS targetId,selector,motivation,body,color,created_at AS createdAt,updated_at AS updatedAt FROM annotations WHERE ${annotationWhere} ORDER BY id`
      )
      .all(...annotationArgs) as NativeAnnotationObservation[]
    for (const row of annotations) {
      if (typeof row.selector === 'string') {
        try {
          row.selector = JSON.parse(row.selector)
        } catch {
          /* Preserve invalid native data without inventing an anchor. */
        }
      }
    }
    let snapshot: NativeObservationSnapshot
    const assets: NativeObservationProof['assets'] = []
    if (baseSelector === 'native-v1') {
      const basis = noteBasis(db, root.entityId, maxBytes),
        state = basis.state
      bytes += basis.bytes
      units += basis.units
      if (bytes > maxBytes || units > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
      if (payloadHash(state) !== original.snapshotHash) throw new StaleInputError()
      const ids = JSON.stringify(basis.images)
      reserve('asset_texts', 'asset_id IN (SELECT value FROM json_each(?))', ['asset_id', 'text', 'engine', 'updated_at'], [ids])
      const recognizedTexts = db
        .prepare(
          'SELECT asset_id AS assetId,text,engine,updated_at AS updatedAt FROM asset_texts WHERE asset_id IN (SELECT value FROM json_each(?)) ORDER BY asset_id'
        )
        .all(ids) as NativeImageObservation[]
      for (const id of basis.images) assets.push({ id, epoch: epoch(db, 'asset', id) })
      snapshot = { kind: 'note', noteId: root.entityId, state, supplements: { annotations, recognizedTexts } }
    } else if (baseSelector === 'recognition-v1') {
      reserve(
        'source_pages',
        'source_id=?',
        ['source_id', 'page', 'need', 'status', 'engine', 'text', 'blocks', 'input_frame', 'error', 'updated_at'],
        [root.entityId]
      )
      const pages = db
        .prepare(
          'SELECT source_id AS sourceId,page,need,status,engine,text,blocks,input_frame AS inputFrame,error,updated_at AS updatedAt FROM source_pages WHERE source_id=? ORDER BY page,need'
        )
        .all(root.entityId) as NativeRecognitionObservation[]
      snapshot = { kind: 'recognition', sourceId: root.entityId, observations: { annotations, pages } }
    } else if (baseSelector === 'subtitles-v1') {
      snapshot = { kind: 'subtitles', sourceId: root.entityId, annotations }
    } else {
      reserve(
        'source_segments',
        "source_id=? AND kind='transcript'",
        ['id', 'source_id', 'ordinal', 'kind', 'locator', 'text', 'heading', 'hash', 'created_at', 'updated_at'],
        [root.entityId]
      )
      const transcripts = db
        .prepare(
          "SELECT id,source_id AS sourceId,ordinal,kind,locator,text,heading,hash,created_at AS createdAt,updated_at AS updatedAt FROM source_segments WHERE source_id=? AND kind='transcript' ORDER BY ordinal,id"
        )
        .all(root.entityId) as NativeTranscriptObservation[]
      snapshot = { kind: 'media', sourceId: root.entityId, annotations, transcripts }
    }
    const observed = snapshot.kind === 'note' ? { ...snapshot, state: original.snapshotHash } : snapshot,
      serialized = JSON.stringify(observed)
    if (Buffer.byteLength(serialized) + (snapshot.kind === 'note' ? snapshot.state.byteLength : 0) > maxBytes)
      throw new NativeSnapshotLimitError()
    const rootEpoch = epoch(db, root.entityType, root.entityId),
      proof: NativeObservationProof = { version: 1, hash: payloadHash(serialized), rootEpoch, assets: structuredClone(assets) }
    const assertCurrent = () => {
      assertKnowledgeConnection(db)
      const live = db
        .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
        .get(root.entityType, root.entityId) as { epoch: number } | undefined
      if (
        live?.epoch !== original.sourceEpoch ||
        epoch(db, root.entityType, root.entityId) !== rootEpoch ||
        assets.some((asset) => epoch(db, 'asset', asset.id) !== asset.epoch)
      )
        throw new StaleInputError()
    }
    assertCurrent()
    return { snapshot, proof, assertCurrent }
  })()
}
