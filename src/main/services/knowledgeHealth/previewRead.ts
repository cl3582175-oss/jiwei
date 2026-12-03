import type Database from 'better-sqlite3'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { RepresentationView, PreviewTextRow, OriginalTableReading } from '@shared/knowledgeHealth'
import { sameSource, SourceLocationSchema, type SourceIR, type SourceLocation } from '@shared/ragCore'
import { decodeSourceText } from '@shared/sourceText'
import { readNativeArtifact } from '../parsers/nativeDocument'
import { RepresentationRevisions } from '../ai/representationRevisions'
import type { StoredManifest, VaultRef } from '../ai/representationStore'
import { captureOpenedNoteText } from '../noteReadSnapshot'
import { NativeSnapshotLimitError } from '../nativeReadSnapshot'
import { captureOpenedSourceText } from '../sourceReadSnapshot'
import { payloadHash } from '../../db/derivedPayloads'
import { assertPublicLocalPreviewRoot, authorizePreviewRevision } from './previewPolicy'
import type { KnowledgeAccess } from './access'
import { readNativeOriginalTable } from './nativeOriginalTable'
import { readNativeOriginalWord } from './nativeOriginalWord'

class SnapshotRevisions extends RepresentationRevisions {
  getManifest(_ref: VaultRef): StoredManifest {
    throw new Error('READ_SNAPSHOT_REQUIRED')
  }
}
export interface PreviewBinding {
  input: HealthInput<'loadRepresentation'>
  sourceEpoch: number
  policyEpoch: number
  stateHash: string
  revisionId: string | null
  originalHash: string | null
  assetId: string | null
}
export interface PreviewRead {
  view: RepresentationView
  binding: PreviewBinding
  /** Transient original metadata, not body evidence or a retained receipt cache. */
  originalSource?: { title: string; format: string }
  /** Original native facts await file-byte verification in the preview owner. */
  nativeTable?: OriginalTableReading
  /** The preview owner verifies the asset before admitting these rows and targets. */
  nativeWord?: NonNullable<ReturnType<typeof readNativeOriginalWord>>
  /** Raw subtitle blocks whose cue identities come from the same original artifact. */
  originalSubtitleRows?: PreviewTextRow[]
  /** Receipt-local coordinates, never parser text substituted for original bytes. */
  originalTextLocations?: Extract<SourceLocation, { kind: 'text' }>[]
}
/** Native text locations are original codepoints only for this byte-backed
 * parser. Canonical sourceMaps/textRange offsets belong to another text space. */
export function readOriginalTextLocations(
  ir: SourceIR,
  bytes: Uint8Array,
  revisionId: string
): NonNullable<PreviewRead['originalTextLocations']> {
  if (ir.formatFamily !== 'document' || payloadHash(bytes) !== ir.artifactHash) return []
  try {
    const envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!['txt', 'md'].includes(envelope.format)) return []
    const payload = readNativeArtifact({
      version: envelope.version,
      format: envelope.format,
      hash: ir.artifactHash,
      sourceHash: ir.snapshotHash,
      bytes
    })
    if (payload.engine.name !== 'jiwei-document-structure' || payload.engine.version !== 'structure-v1') return []
    const raw = payload.raw as { encoding?: { sourceBytes?: unknown } },
      source = raw?.encoding?.sourceBytes
    if (!(source instanceof Uint8Array) || payloadHash(source) !== ir.snapshotHash) return []
    const original = [...decodeSourceText(source).text],
      ranges = new Set<string>()
    for (const node of payload.nodes) {
      const loc = node.location
      if (
        node.text === null ||
        loc.kind !== 'text' ||
        loc.validationStatus !== 'verified' ||
        loc.precision !== 'exact' ||
        loc.start >= loc.end ||
        loc.end > original.length
      )
        continue
      if (original.slice(loc.start, loc.end).join('').replace(/\r\n?/g, '\n') === node.text) ranges.add(loc.start + ':' + loc.end)
    }
    return ir.nodes.flatMap((node) =>
      node.nativeRefs.flatMap((span) => {
        const loc = span.location
        return loc.kind === 'text' &&
          loc.validationStatus === 'verified' &&
          loc.precision === 'exact' &&
          loc.revisionId === revisionId &&
          span.revisionId === revisionId &&
          span.sourceSnapshotHash === ir.snapshotHash &&
          sameSource(span.rootRef, ir.rootRef) &&
          ranges.has(loc.start + ':' + loc.end)
          ? [loc]
          : []
      })
    )
  } catch {
    // Readable originals remain readable; an unproved artifact grants no navigation.
    return []
  }
}

function readOriginalSubtitleRows(ir: SourceIR, bytes: Buffer, revisionId: string, format: 'srt' | 'vtt'): PreviewTextRow[] {
  if (ir.formatFamily !== 'media') return []
  try {
    const { version } = JSON.parse(bytes.toString('utf8'))
    const payload = readNativeArtifact({ version, format: 'media', hash: ir.artifactHash, sourceHash: ir.snapshotHash, bytes })
    const { observation, originalSubtitle } = payload.raw as {
      observation?: { origin?: string; engine?: { name?: string; version?: string } }
      originalSubtitle?: {
        format: string
        sourceBytes: unknown
        blocks: { key: string; raw: string; range: { utf16Start: number; utf16End: number } }[]
      }
    }
    if (
      observation?.origin !== 'subtitles' ||
      observation.engine?.name !== 'jiwei-original-subtitles' ||
      observation.engine.version !== 'original-v1' ||
      originalSubtitle?.format !== format ||
      !(originalSubtitle.sourceBytes instanceof Uint8Array) ||
      payloadHash(originalSubtitle.sourceBytes) !== ir.snapshotHash ||
      !Array.isArray(originalSubtitle.blocks)
    )
      return []
    const { text } = decodeSourceText(originalSubtitle.sourceBytes, { allowUtf16: true })
    const locations = new Map<string, SourceLocation>()
    for (const { location, view } of payload.nodes) {
      if (view === 'original' && location.kind === 'media' && location.segmentId && location.validationStatus === 'verified')
        locations.set(location.segmentId, SourceLocationSchema.parse({ ...location, revisionId }))
    }
    let previousEnd = 0
    return originalSubtitle.blocks.map(({ key, raw, range: { utf16Start, utf16End } }, index) => {
      if (
        key !== `subtitle:${index}` ||
        !Number.isSafeInteger(utf16Start) ||
        !Number.isSafeInteger(utf16End) ||
        utf16Start < previousEnd ||
        utf16End < utf16Start ||
        utf16End > text.length ||
        text.slice(utf16Start, utf16End) !== raw
      )
        throw new Error('ORIGINAL_SUBTITLE_BLOCK_UNVERIFIED')
      previousEnd = utf16End
      return { id: key, kind: 'paragraph', text: raw, location: locations.get(key) ?? null }
    })
  } catch {
    // The original bytes can still be opened without an attested cue location.
    return []
  }
}
/** Body reads use an explicit local-preview owner, never visible metadata as authority. */
export function readPreviewSnapshot(
  connection: Database.Database,
  vaultId: string,
  input: HealthInput<'loadRepresentation'>,
  live?: { access: KnowledgeAccess; conversationId?: string },
  options?: { includeOriginalStructure: boolean }
): PreviewRead {
  const { ref } = input
  if (ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (live) {
    const auth = live.access.authorize({
      rootRef: ref,
      purpose: 'local_preview',
      sink: { type: 'local' },
      conversationId: input.conversationId ?? null
    })
    if (auth.decision !== 'allowed') throw new Error('RESTRICTED')
  } else {
    if (input.conversationId) throw new Error('RESTRICTED')
    assertPublicLocalPreviewRoot(connection, vaultId, ref)
  }
  return connection.transaction(() => {
    const source = connection
      .prepare(
        ref.entityType === 'source'
          ? 'SELECT title,kind,asset_id,url,original_name,deleted_at FROM sources WHERE id=?'
          : "SELECT title,'note' AS kind,NULL AS asset_id,deleted_at FROM notes WHERE id=?"
      )
      .get(ref.entityId) as { title: string; kind: string; asset_id: string | null; deleted_at: number | null }
    if (!source || source.deleted_at !== null) throw new Error('RESTRICTED')
    const epoch = connection
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(ref.entityType, ref.entityId) as { epoch: number } | undefined
    const policy = connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
    if (!epoch) throw new Error('STALE_INPUT')
    const sourceOriginal = ref.entityType === 'source' && input.view === 'original'
    const active = connection
      .prepare(
        `SELECT e.revision_id,r.original_content_hash FROM active_index a
           JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id
           LEFT JOIN representation_revisions r ON r.id=e.revision_id
           WHERE a.key='retrieval' AND e.root_type=? AND e.root_id=?`
      )
      .get(ref.entityType, ref.entityId) as { revision_id: string; original_content_hash: string | null } | undefined
    let revisionId = input.revisionId ?? active?.revision_id ?? null
    // Current browsing can verify the present asset before its revision is
    // published. An explicit revision always keeps its own byte identity.
    if (sourceOriginal && !input.revisionId && source.asset_id && active?.original_content_hash !== source.asset_id) revisionId = null
    const capture = () =>
      ref.entityType === 'note' ? captureOpenedNoteText(connection, ref.entityId) : captureOpenedSourceText(connection, ref.entityId)
    // An immutable body has its own proof; decoding today's editor state would make
    // valid history depend on unrelated malformed or oversized current content.
    let captured = ref.entityType === 'note' && input.view === 'original' ? capture() : null
    const stateHash = () =>
      payloadHash(JSON.stringify([source, epoch, policy, active, captured?.textSnapshotHash, captured?.nativeStateHash]))
    const binding: PreviewBinding = {
      input,
      sourceEpoch: epoch.epoch,
      policyEpoch: policy.epoch,
      stateHash: stateHash(),
      revisionId,
      originalHash: captured?.originalHash ?? null,
      assetId: source.asset_id
    }
    const unknown = { status: 'unknown' as const, reasonCode: 'CAPABILITY_NOT_MEASURED' }
    const view: RepresentationView = {
      ref,
      revisionId: null,
      view: input.view,
      identity: { kind: 'unavailable' },
      previewId: null,
      reading: null,
      state: 'unavailable',
      capabilities: { parse: unknown, preview: unknown, locate: unknown, edit: { status: 'unavailable', reasonCode: 'READ_ONLY_VIEW' } },
      precision: 'unknown',
      units: { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: 'NO_REPRESENTATION' } },
      projections: [],
      sourceIR: null,
      coverage: [],
      reasonCode: null
    }
    let rows: PreviewTextRow[]
    let revision: ReturnType<SnapshotRevisions['readSnapshotRevision']> | null = null
    if (revisionId) {
      try {
        const authority = authorizePreviewRevision(connection, vaultId, ref, revisionId, live)
        revision = new SnapshotRevisions(connection, vaultId).readSnapshotRevision({ vaultId, id: revisionId }, authority)
      } catch (error) {
        if (input.revisionId) throw error
        if (!(error instanceof Error) || !['NO_PAYLOAD', 'RESTRICTED'].includes(error.message)) throw error
      }
      if (!revision?.sourceIR && !input.revisionId) {
        revisionId = null
        view.revisionId = null
        binding.revisionId = null
      }
    }
    if (revisionId && revision?.sourceIR) {
      const origin = connection.prepare('SELECT origin FROM representation_revisions WHERE id=?').get(revisionId) as { origin: string }
      if ((input.view === 'corrected' && origin.origin !== 'human') || (input.view === 'machine' && origin.origin === 'human')) {
        view.reasonCode = 'REPRESENTATION_VIEW_UNAVAILABLE'
        return { view, binding }
      }
      view.revisionId = revisionId
      view.identity = { kind: 'immutable_revision', revisionId, snapshotHash: revision.sourceIR.snapshotHash }
      view.sourceIR = revision.sourceIR
      view.capabilities = { ...revision.sourceIR.capabilities, edit: { status: 'unavailable', reasonCode: 'READ_ONLY_VIEW' } }
      view.units = {
        items: revision.units.map((u) => u.unit),
        nextCursor: null,
        total: { state: 'known', value: revision.units.length, unit: 'unit' }
      }
      view.unitTexts = revision.units.map((value) => ({ unitId: value.unit.unitId, text: value.text }))
      view.projections = revision.projections
      view.coverage = [revision.sourceIR.contentInventory]
      rows =
        input.view === 'chunks'
          ? revision.units
              .filter((u) => u.text !== null)
              .map((u) => ({ id: u.unit.unitId, kind: u.unit.kind, text: u.text!, location: u.unit.orderedSpans[0]?.location ?? null }))
          : revision.sourceIR.nodes
              .filter((n) => n.text !== null)
              .map((n) => ({ id: n.id, kind: n.kind, text: n.text!, location: n.nativeRefs[0]?.location ?? null }))
      binding.originalHash = revision.sourceIR.snapshotHash
    } else {
      if (input.revisionId) {
        view.reasonCode = 'HISTORICAL_BODY_UNAVAILABLE'
        return { view, binding }
      }
      if (input.view === 'corrected' || input.view === 'chunks') {
        view.reasonCode = 'NO_REPRESENTATION'
        return { view, binding }
      }
      if (sourceOriginal) {
        // The original file/recording owner must verify bytes before a capture is
        // issued. An empty extraction is neither read nor fabricated here.
        view.reasonCode = 'ORIGINAL_UNAVAILABLE'
        return { view, binding, originalSource: { title: source.title, format: source.kind } }
      }
      try {
        captured ??= capture()
      } catch (error) {
        if (ref.entityType !== 'source' || !(error instanceof SyntaxError || error instanceof NativeSnapshotLimitError)) throw error
        view.reasonCode = error instanceof NativeSnapshotLimitError ? error.code : 'CURRENT_EXTRACTION_INVALID'
        return { view, binding }
      }
      binding.stateHash = stateHash()
      binding.originalHash = captured.originalHash
      view.identity = { kind: 'captured_current', captureId: '', snapshotHash: captured.textSnapshotHash }
      view.reasonCode = captured.provenance === 'captured_current_legacy' ? 'CURRENT_LEGACY_EXTRACTION' : 'CURRENT_NATIVE_STATE'
      rows =
        captured.kind === 'source'
          ? captured.segments.map((s) => ({ id: s.id, kind: s.kind, text: s.text, location: null }))
          : captured.blocks.map((b) => ({ id: b.id, kind: b.kind, text: b.text, location: null }))
    }
    if (input.view === 'original' && revisionId && captured?.kind === 'note') {
      if (captured.nativeStateHash !== binding.originalHash) {
        view.state = 'unavailable'
        view.reasonCode = 'HISTORICAL_ORIGINAL_UNAVAILABLE'
        view.sourceIR = null
        view.units = { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: view.reasonCode } }
        view.unitTexts = []
        view.projections = []
        view.coverage = []
        return { view, binding }
      }
      rows = captured.blocks.map((b) => ({ id: b.id, kind: b.kind, text: b.text, location: null }))
    }
    // Text from parser/native capture is never an original file preview.
    view.reading = {
      title: source.title,
      format: source.kind,
      rows: input.view === 'original' && ref.entityType === 'source' ? [] : rows,
      original: { state: 'unavailable', reasonCode: revisionId ? 'HISTORICAL_ORIGINAL_UNAVAILABLE' : 'ORIGINAL_UNAVAILABLE' }
    }
    view.state = rows.length ? 'available' : 'partial'
    view.precision = rows.length ? 'unit' : 'unknown'
    const nativeStructure =
      options?.includeOriginalStructure &&
      input.view === 'original' &&
      ref.entityType === 'source' &&
      revision?.sourceIR &&
      revision.artifactBytes
        ? { ir: revision.sourceIR, bytes: revision.artifactBytes, id: revision.revision.id }
        : null
    if (!nativeStructure) return { view, binding }
    const { ir, bytes, id } = nativeStructure
    const asset = binding.assetId
      ? (connection.prepare('SELECT ext FROM assets WHERE id=?').get(binding.assetId) as { ext: string } | undefined)
      : undefined
    const nativeTable = readNativeOriginalTable(ir, bytes, id),
      nativeWord = asset?.ext === 'docx' ? readNativeOriginalWord(ir, bytes, id) : null,
      originalTextLocations = asset?.ext === 'docx' ? [] : readOriginalTextLocations(ir, bytes, id),
      originalSubtitleRows = asset?.ext === 'srt' || asset?.ext === 'vtt' ? readOriginalSubtitleRows(ir, bytes, id, asset.ext) : []
    return {
      view,
      binding,
      ...(nativeTable ? { nativeTable } : {}),
      ...(nativeWord ? { nativeWord } : {}),
      ...(originalTextLocations.length ? { originalTextLocations } : {}),
      ...(originalSubtitleRows.length ? { originalSubtitleRows } : {})
    }
  })()
}
