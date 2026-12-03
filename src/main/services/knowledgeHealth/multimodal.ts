import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { v7 as uuidv7 } from 'uuid'
import { sameSource, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import {
  MultimodalReadInputSchema,
  MultimodalVerificationSchema,
  MultimodalKindSchema,
  SpeakerReferenceChoicesInputSchema,
  SpeakerReferenceChoicesSchema,
  type MultimodalReadInput,
  type MultimodalVerification,
  type MultimodalRecord,
  type MultimodalKind,
  type SpeakerReferenceChoicesInput,
  type SpeakerReferenceChoices
} from '@shared/knowledgeMultimodal'
import { payloadHash } from '../../db/derivedPayloads'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { readNativeArtifact, type NativeDocumentPayload, type NativeNode } from '../parsers/nativeDocument'
import { MediaObservationSchema } from '../parsers/mediaUnits'
import { createKnowledgeAccess } from './access'
import { authorizePreviewRevision } from './previewPolicy'
import { assertRegisteredKnowledgeConnection } from './vault'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { captureHumanMediaCueAuthority, authorizeHumanMediaCue } from './humanMediaCue'
import { listPersonReferenceChoices, readPersonReferenceAvailability } from '../peopleReferences'
import type { HealthPatch } from '@shared/knowledgeHealth'

const kinds = MultimodalKindSchema.options
type Node = SourceIR['nodes'][number]
const locationKey = (location: SourceSpanRef['location'] | NativeNode['location']) => {
  const { revisionId: _revision, ...native } = location as SourceSpanRef['location']
  return JSON.stringify(native)
}
function nativeMetadata(bytes: Buffer | null, ir: SourceIR) {
  let payload: NativeDocumentPayload | null = null
  const formulas = new Set<string>(),
    locations = new Map<string, NativeNode[]>()
  if (bytes)
    try {
      const envelope = JSON.parse(bytes.toString())
      payload = readNativeArtifact({
        version: envelope.version,
        format: envelope.format,
        hash: ir.artifactHash,
        sourceHash: ir.snapshotHash,
        bytes
      })
      for (const node of payload.nodes)
        for (const location of node.locations ?? [node.location]) {
          const key = locationKey(location),
            entries = locations.get(key) ?? []
          if (!entries.includes(node)) entries.push(node)
          locations.set(key, entries)
        }
      const raw = z.object({ kind: z.literal('note'), doc: z.unknown() }).safeParse(payload.raw)
      if (raw.success) {
        const pending = [{ node: raw.data.doc, path: '0', depth: 0 }]
        let visited = 0
        while (pending.length) {
          const current = pending.pop()!
          if (++visited > 100000 || current.depth > 128) throw new Error('RESOURCE_LIMIT')
          const value = z.object({ type: z.string().optional(), content: z.array(z.unknown()).optional() }).parse(current.node)
          if (value.type === 'inlineMath' || value.type === 'blockMath') formulas.add('yjs:' + current.path)
          value.content?.forEach((node, index) => pending.push({ node, path: current.path + '.' + index, depth: current.depth + 1 }))
        }
      }
    } catch {
      payload = null
      locations.clear()
      formulas.clear()
    }
  const media =
    payload?.format === 'media' ? MediaObservationSchema.safeParse((payload.raw as { observation?: unknown })?.observation) : null
  return {
    payload,
    formulas,
    speakerBasis: (key: string | null) => {
      const cue = key?.match(/^cue:(\d+)(?::speaker)?$/)
      return cue && media?.success ? (media.data.cues[Number(cue[1])]?.speaker?.basis ?? ('unknown' as const)) : ('unknown' as const)
    },
    forNode: (node: Node) => {
      for (const span of node.nativeRefs) {
        const values = locations.get(locationKey(span.location))
        if (values?.length === 1) return values[0]
      }
      return null
    }
  }
}
/** A bounded view of retained results, with metadata-only readability for an
 * existing opaque person reference and an explicitly requested person picker.
 * No OCR/ASR/model execution, biometrics, source writes or separate draft owner. */
export class MultimodalReader {
  constructor(
    private readonly opened: OpenedRepresentationVault,
    private readonly actor: string
  ) {}
  private base(input: Pick<MultimodalReadInput, 'ref' | 'revisionId'>) {
    const { connection: db, vaultId } = this.opened,
      access = createKnowledgeAccess(db, vaultId),
      epoch = access.policyStamp().epoch,
      denied = (state: 'restricted' | 'unavailable', reasonCode: string) => ({ state, reasonCode }) as const,
      metadata = access.visibleMetadata(input.ref)
    if (
      !this.actor.trim() ||
      !metadata ||
      metadata.private ||
      access.authorize({ rootRef: input.ref, purpose: 'local_preview', sink: { type: 'local' } }).decision !== 'allowed'
    )
      return denied('restricted', 'MULTIMODAL_RESTRICTED')
    const row = db
      .prepare(
        'SELECT origin,author,availability,parser_profile_id,source_epoch,content_hash FROM representation_revisions WHERE id=? AND root_type=? AND root_id=?'
      )
      .get(input.revisionId, input.ref.entityType, input.ref.entityId) as
      | {
          origin: string
          author: string
          availability: string
          parser_profile_id: string | null
          source_epoch: number
          content_hash: string
        }
      | undefined
    if (!row || row.availability !== 'available') return denied('unavailable', 'MULTIMODAL_REVISION_UNAVAILABLE')
    if (
      row.origin === 'human' &&
      row.author !== this.actor &&
      !db
        .prepare(
          "SELECT 1 FROM index_manifest_entries e JOIN index_publications p ON p.to_manifest_id=e.manifest_id WHERE e.revision_id=? AND p.availability='available' LIMIT 1"
        )
        .get(input.revisionId)
    )
      return denied('restricted', 'MULTIMODAL_RESTRICTED')
    const revision = new RepresentationStore(this.opened).readSnapshotRevision(
        { vaultId, id: input.revisionId },
        authorizePreviewRevision(db, vaultId, input.ref, input.revisionId, { access })
      ),
      ir = revision.sourceIR
    if (!ir || revision.availability !== 'available' || !sameSource(ir.rootRef, input.ref))
      return denied('unavailable', 'MULTIMODAL_REVISION_UNAVAILABLE')
    const parser = db
      .prepare('SELECT id profileId,engine,package_version version FROM parser_profiles WHERE id=?')
      .get(ir.parserProfileId) as { profileId: string; engine: string; version: string } | undefined
    if (!parser) return denied('unavailable', 'MULTIMODAL_PARSER_METADATA_UNAVAILABLE')
    return { state: 'available' as const, access, epoch, row, revision, ir, parser }
  }
  read(raw: MultimodalReadInput): MultimodalVerification {
    const input = MultimodalReadInputSchema.parse(raw),
      { connection: db, vaultId } = this.opened
    if (input.ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    assertRegisteredKnowledgeConnection(db, vaultId)
    return db.transaction(() => {
      const empty = (state: 'restricted' | 'unavailable', reason: string): MultimodalVerification =>
        MultimodalVerificationSchema.parse({
          ref: input.ref,
          revisionId: input.revisionId,
          state,
          snapshotHash: null,
          parser: null,
          records: [],
          nextCursor: null,
          summaries: kinds.map((kind) => ({
            kind,
            state: 'unknown',
            recordCount: { state: 'unknown', value: null, reasonCode: reason },
            engineState: 'not_checked',
            reasonCodes: [reason]
          })),
          coverage: 'recorded_results_only',
          reasonCodes: [reason],
          total: { state: 'unknown', value: null, reasonCode: reason }
        })
      const base = this.base(input)
      if (base.state !== 'available') return empty(base.state, base.reasonCode)
      const { access, epoch, row, revision, ir, parser } = base
      const native = nativeMetadata(revision.artifactBytes, ir),
        reasons = new Set<string>(['MULTIMODAL_INVENTORY_NOT_COMPLETE', 'RESULTS_DO_NOT_ATTEST_INSTALLED_ENGINES'])
      if (!native.payload) reasons.add('NATIVE_MODALITY_METADATA_NOT_RETAINED')
      let textMap: ReturnType<typeof createSourceTextMap> | null = null
      try {
        textMap = createSourceTextMap(ir)
      } catch {
        reasons.add('MULTIMODAL_EDIT_TEXT_MAP_UNAVAILABLE')
      }
      const auxiliaryByNode = new Map<string, MultimodalRecord['auxiliary']>()
      for (const value of revision.units)
        for (const span of value.unit.orderedSpans) {
          const values = auxiliaryByNode.get(span.unitId) ?? []
          for (const item of value.unit.auxiliary ?? [])
            if (!values.some((old) => old.field === item.field && old.origin === item.origin && old.value === item.value))
              values.push({ field: item.field, value: item.value, origin: item.origin })
          auxiliaryByNode.set(span.unitId, values)
        }
      const issuesByNode = new Map<string, string[]>()
      for (const issue of ir.issues)
        for (const span of issue.spans) {
          const values = issuesByNode.get(span.unitId) ?? []
          values.push(issue.code)
          issuesByNode.set(span.unitId, values)
        }
      const records: MultimodalRecord[] = []
      const mediaEdits = new Map<string, { anchor: SourceSpanRef; beforeHash: string; mediaRef: SourceSpanRef }>()
      for (const node of ir.nodes) {
        const original = native.forNode(node),
          issues = [...new Set(issuesByNode.get(node.id) ?? [])],
          auxiliary = auxiliaryByNode.get(node.id) ?? [],
          hasFormula = node.cell?.formula !== null && node.cell?.formula !== undefined,
          selected = new Set<MultimodalKind>(),
          model =
            issues.some((code) => /^MODEL_(FIGURE|DESCRIPTION)/.test(code)) ||
            (!!original?.key.endsWith(':speaker') && issues.includes('MODEL_SPEAKER_UNVERIFIED')) ||
            (!!original?.key.endsWith(':scene') && issues.includes('MODEL_SCENE_UNVERIFIED'))
        if (
          node.kind === 'image' ||
          node.ocrPageFrame ||
          issues.some((code) => code === 'MODEL_FIGURE_DESCRIPTION_UNVERIFIED' || code === 'OCR_CACHED_TEXT_IS_DERIVED_EVIDENCE')
        )
          selected.add('image')
        if (hasFormula || native.formulas.has(original?.key ?? '') || ['formula', 'equation', 'math'].includes(node.document?.role ?? ''))
          selected.add('formula')
        if (ir.formatFamily === 'media' && node.kind === 'media' && node.text !== null) selected.add('transcript')
        if (original?.key.endsWith(':speaker') && native.payload?.format === 'media') selected.add('speaker')
        for (const span of node.nativeRefs)
          if (span.location.kind === 'media') {
            selected.add('time_range')
            if (span.location.speakerRef) selected.add('speaker')
            if (span.location.frame !== undefined) selected.add('keyframe')
          }
        if (node.speakerReferenceOverride) selected.add('speaker')
        if (issues.includes('MODEL_FIGURE_DESCRIPTION_UNVERIFIED') || auxiliary.some((value) => value.field === 'description'))
          selected.add('description')
        if (!selected.size) continue
        if (node.nativeRefs.length > 200 || auxiliary.length > 200) throw new Error('RESOURCE_LIMIT')
        const verified = node.nativeRefs.find(
            (span) =>
              span.unitId === node.id &&
              span.location.validationStatus === 'verified' &&
              ['exact', 'unit'].includes(span.location.precision)
          ),
          navigation =
            node.nativeRefs.find(
              (span) =>
                span.location.kind === 'page' &&
                span.location.validationStatus === 'verified' &&
                ['exact', 'unit'].includes(span.location.precision)
            ) ??
            verified ??
            null,
          text = node.text !== null && node.text.length <= 1000000 ? node.text : null
        const humanTime = node.mediaTimeOverride ?? null,
          humanSpeaker = node.speakerReferenceOverride ?? null,
          speakerReadability: MultimodalRecord['speakerReadability'] =
            humanSpeaker?.reference.kind === 'person'
              ? { state: 'unknown', reasonCode: 'PERSON_READABILITY_NOT_COLLECTED' }
              : { state: 'not_applicable' }
        if (node.text !== null && text === null) issues.push('MULTIMODAL_TEXT_RESOURCE_LIMIT')
        const operations: NonNullable<MultimodalRecord['edit']>['operations'] = [],
          basis: MultimodalRecord['basis'] =
            row.origin === 'human'
              ? 'human_revision'
              : model
                ? 'model'
                : node.nativeRefs.some((span) => span.view === 'original')
                  ? 'direct'
                  : node.nativeRefs.some((span) => span.view === 'machine')
                    ? 'extracted'
                    : 'unknown'
        let anchor: SourceSpanRef | null = null,
          beforeHash: string | null = null
        if (verified && text !== null) {
          try {
            const value = textMap?.resolve(verified)
            if (value) {
              anchor = value.span
              beforeHash = value.span.textRange.rangeHash
              if (!hasFormula) operations.push('text_correct')
            }
          } catch {
            /* An unavailable/empty text map does not become an edit grant. */
          }
          if (anchor && beforeHash) {
            operations.push('aux_edit')
            if (
              node.ocrPageFrame &&
              node.nativeRefs.some(
                (span) => span.location.kind === 'page' && span.location.validationStatus === 'verified' && !span.location.rects?.length
              )
            )
              operations.push('ocr_region')
            if (
              node.cell &&
              node.nativeRefs.some((span) => span.location.kind === 'sheet' && span.location.validationStatus === 'verified')
            )
              operations.push('table_correct')
          }
        }
        if (!anchor || !operations.length) issues.push('MULTIMODAL_DRAFT_ANCHOR_UNAVAILABLE')
        const mediaRef = node.nativeRefs.find(
          (span) => span.unitId === node.id && span.location.kind === 'media' && ['unit', 'exact'].includes(span.location.precision)
        )
        if (mediaRef && text !== null)
          try {
            const value = textMap?.resolve(mediaRef)
            if (value) mediaEdits.set(node.id, { anchor: value.span, beforeHash: value.span.textRange.rangeHash, mediaRef })
          } catch {
            /* No caller-supplied text or anchor is substituted. */
          }
        if (hasFormula) issues.push('FORMULA_NOT_RECALCULATED_SOURCE_EXPRESSION_READ_ONLY')
        if (node.document?.basis === 'model') issues.push('DOCUMENT_STRUCTURE_MODEL_SUGGESTION')
        records.push({
          nodeId: node.id,
          kinds: [...selected],
          basis,
          speakerBasis: selected.has('speaker') ? native.speakerBasis(original?.key ?? null) : null,
          structureBasis: node.document ? (node.document.basis ?? 'unknown') : null,
          text,
          nativeRefs: node.nativeRefs,
          navigation,
          edit:
            anchor && beforeHash && operations.length
              ? {
                  ref: input.ref,
                  revisionId: input.revisionId,
                  nodeId: node.id,
                  anchor,
                  beforeHash,
                  operations,
                  operation: operations[0],
                  mediaRef: null,
                  humanTime,
                  humanSpeaker,
                  speakerReadability
                }
              : null,
          cell: node.cell ?? null,
          pageFrame: node.ocrPageFrame ?? null,
          humanRegion: node.ocrRegionOverride ?? null,
          humanTime,
          humanSpeaker,
          speakerReadability,
          auxiliary,
          reasonCodes: [...new Set(issues)].slice(0, 64)
        })
      }
      const summary = kinds.map((kind) => {
          const count = records.filter((record) => record.kinds.includes(kind)).length,
            unavailable = ir.issues
              .map((issue) => issue.code)
              .filter((code) =>
                kind === 'keyframe'
                  ? code === 'FRAME_ANALYSIS_UNAVAILABLE'
                  : kind === 'transcript'
                    ? code === 'TRANSCRIPT_UNAVAILABLE'
                    : kind === 'speaker'
                      ? code === 'SPEAKER_UNAVAILABLE'
                      : false
              )
          return {
            kind,
            state: count
              ? ('observed' as const)
              : unavailable.length
                ? ('unavailable' as const)
                : native.payload
                  ? ('not_collected' as const)
                  : ('unknown' as const),
            recordCount: count
              ? { state: 'known' as const, value: count }
              : { state: 'unknown' as const, value: null, reasonCode: 'MODALITY_RESULT_NOT_COLLECTED' },
            engineState: 'not_checked' as const,
            reasonCodes: count
              ? ['RECORDED_RESULTS_NOT_ENGINE_ATTESTATION']
              : unavailable.length
                ? unavailable.slice(0, 16)
                : ['MODALITY_RESULT_NOT_COLLECTED']
          }
        }),
        filtered = input.kinds ? records.filter((record) => record.kinds.some((kind) => input.kinds!.includes(kind))) : records,
        pageSize = input.pageSize ?? 50,
        digest = payloadHash(
          JSON.stringify({ input: { ...input, cursor: undefined }, actor: this.actor, epoch, records, snapshotHash: ir.snapshotHash })
        ),
        page = healthPageStart(db, digest, input.cursor),
        end = page.offset + pageSize,
        items = filtered.slice(page.offset, end)
      for (const record of items)
        if (record.humanSpeaker?.reference.kind === 'person') {
          record.speakerReadability = readPersonReferenceAvailability(record.humanSpeaker.reference.personRef)
          if (record.edit) record.edit.speakerReadability = record.speakerReadability
        }
      const candidates = items.flatMap((record) => {
        const target = mediaEdits.get(record.nodeId)
        return target
          ? [
              {
                record,
                target,
                patch: {
                  type: 'media_time' as const,
                  operationId: uuidv7(),
                  baseRevisionId: input.revisionId,
                  anchor: target.anchor,
                  beforeHash: target.beforeHash,
                  unitRef: target.anchor,
                  mediaRef: target.mediaRef,
                  beforeRange: record.humanTime?.range ?? null,
                  range: record.humanTime?.range ?? null,
                  reason: 'LOCAL_TYPED_ANNOTATION_AVAILABILITY'
                }
              }
            ]
          : []
      })
      if (candidates.length && !db.readonly) {
        try {
          const authority = captureHumanMediaCueAuthority(
            this.opened,
            this.actor,
            { ref: input.ref, revision, row },
            candidates.map((item) => item.patch)
          )
          for (const { record, target, patch } of candidates)
            try {
              authorizeHumanMediaCue(authority, ir, patch, target.anchor)
              const operations: NonNullable<MultimodalRecord['edit']>['operations'] = [
                ...(record.edit?.operations ?? []),
                'media_time',
                'speaker_reference'
              ]
              record.edit = {
                ref: input.ref,
                revisionId: input.revisionId,
                nodeId: record.nodeId,
                ...target,
                operations,
                operation: operations[0],
                humanTime: record.humanTime,
                humanSpeaker: record.humanSpeaker,
                speakerReadability: record.speakerReadability
              }
              record.reasonCodes = record.reasonCodes.filter((reason) => reason !== 'MULTIMODAL_DRAFT_ANCHOR_UNAVAILABLE')
            } catch {
              record.reasonCodes.push('MULTIMODAL_TYPED_CUE_UNAVAILABLE')
            }
        } catch {
          for (const { record } of candidates) record.reasonCodes.push('MULTIMODAL_TYPED_CUE_UNAVAILABLE')
        }
      }
      for (const record of items) record.reasonCodes = [...new Set(record.reasonCodes)].slice(0, 64)
      if (Buffer.byteLength(JSON.stringify(items)) > 4 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
      if (access.policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
      return MultimodalVerificationSchema.parse({
        ref: input.ref,
        revisionId: input.revisionId,
        state: 'available',
        snapshotHash: ir.snapshotHash,
        parser,
        summaries: summary,
        records: items,
        nextCursor: end < filtered.length ? nextHealthCursor(db, digest, { ...page, offset: end }) : null,
        total: { state: 'known', value: filtered.length },
        coverage: 'recorded_results_only',
        reasonCodes: [...reasons]
      })
    })()
  }

  listSpeakerReferenceChoices(raw: SpeakerReferenceChoicesInput): SpeakerReferenceChoices {
    const input = SpeakerReferenceChoicesInputSchema.parse(raw),
      { connection: db, vaultId } = this.opened
    if (input.ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    assertRegisteredKnowledgeConnection(db, vaultId)
    return db.transaction(() => {
      const result = (state: 'restricted' | 'unavailable', reason: string): SpeakerReferenceChoices =>
          SpeakerReferenceChoicesSchema.parse({
            state,
            ref: input.ref,
            revisionId: input.revisionId,
            nodeId: input.mediaRef.unitId,
            choices: [],
            reasonCodes: [reason]
          }),
        base = this.base(input)
      if (base.state !== 'available') return result(base.state, base.reasonCode)
      if (db.readonly) return result('unavailable', 'CURRENT_WRITABLE_OWNER_REQUIRED')
      const node = base.ir.nodes.find((node) => node.id === input.mediaRef.unitId)
      if (!node || node.text === null || !node.nativeRefs.some((span) => isDeepStrictEqual(span, input.mediaRef)))
        return result('unavailable', 'MULTIMODAL_NATIVE_CUE_UNAVAILABLE')
      const patch: HealthPatch = {
        type: 'speaker_reference',
        operationId: uuidv7(),
        baseRevisionId: input.revisionId,
        anchor: input.mediaRef,
        beforeHash: payloadHash(node.text),
        unitRef: input.mediaRef,
        mediaRef: input.mediaRef,
        beforeReference: node.speakerReferenceOverride?.reference ?? null,
        reference: null,
        reason: 'PERSON_REFERENCE_PICKER_SOURCE_CHECK'
      }
      try {
        const authority = captureHumanMediaCueAuthority(
          this.opened,
          this.actor,
          { ref: input.ref, revision: base.revision, row: base.row },
          [patch]
        )
        authorizeHumanMediaCue(authority, base.ir, patch, input.mediaRef)
      } catch {
        return result('unavailable', 'MULTIMODAL_NATIVE_CUE_UNAVAILABLE')
      }
      const choices = listPersonReferenceChoices().map(({ personRef, name }) => ({ personRef, name }))
      if (base.access.policyStamp().epoch !== base.epoch) throw new Error('PERMISSION_CHANGED')
      return SpeakerReferenceChoicesSchema.parse({
        state: 'available',
        ref: input.ref,
        revisionId: input.revisionId,
        nodeId: node.id,
        choices,
        reasonCodes: ['CURRENT_PROFILE_METADATA_ONLY']
      })
    })()
  }
}
