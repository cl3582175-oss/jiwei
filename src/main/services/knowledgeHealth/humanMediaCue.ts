import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { sameSource, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { readNativeArtifact, type NativeDocumentPayload } from '../parsers/nativeDocument'
import { MediaObservationSchema } from '../parsers/mediaUnits'
import { createKnowledgeAccess, authorizedPayloadScope } from './access'
import { authorizePreviewRevision } from './previewPolicy'
import { assertRegisteredKnowledgeConnection } from './vault'
import type { RebaseRevision } from './drafts'

declare const humanCueBrand: unique symbol
export interface HumanMediaCueAuthority {
  readonly [humanCueBrand]: true
}
type Binding = {
  ir: SourceIR
  payload: NativeDocumentPayload
  observation: z.infer<typeof MediaObservationSchema>
  operations: ReadonlyMap<string, string>
  assertCurrent(): void
}
const owners = new WeakMap<HumanMediaCueAuthority, Binding>()
type CueBase = Pick<RebaseRevision, 'ref' | 'revision'> & { row: Pick<RebaseRevision['row'], 'content_hash' | 'source_epoch'> }
const nativeIdentity = (span: SourceSpanRef) => ({ ...span, textRange: undefined })
const clock = (location: SourceSpanRef['location']) =>
  location.kind === 'media' ? { startMs: location.startMs, endMs: location.endMs } : null
const locationIdentity = (location: SourceSpanRef['location']) => {
  const { revisionId: _revision, ...value } = location
  return value
}

/** Issue only after rereading actual authorized immutable bytes. Neither an IR,
 * a digest, nor a renderer's proof object can issue this private capability. */
export function captureHumanMediaCueAuthority(
  opened: OpenedRepresentationVault,
  actor: string,
  base: CueBase,
  patches: readonly HealthPatch[]
): HumanMediaCueAuthority {
  const { connection: db, vaultId } = opened,
    ir = base.revision.sourceIR!
  assertRegisteredKnowledgeConnection(db, vaultId)
  if (!actor.trim() || getSqlite() !== db || !ir || ir.formatFamily !== 'media' || !sameSource(base.ref, ir.rootRef))
    throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
  const access = createKnowledgeAccess(db, vaultId),
    policy = access.policyStamp().epoch,
    grant = () => access.authorize({ rootRef: base.ref, purpose: 'persistence', sink: { type: 'local' } }),
    stored = db.transaction(() =>
      new RepresentationStore(opened).readSnapshotRevision(
        base.revision.revision,
        authorizePreviewRevision(db, vaultId, base.ref, base.revision.revision.id, { access })
      )
    )()
  if (
    !stored.sourceIR ||
    !stored.artifactBytes ||
    !isDeepStrictEqual(stored.sourceIR, ir) ||
    stored.sourceIR.artifactHash !== payloadHash(stored.artifactBytes)
  )
    throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
  const envelope = JSON.parse(stored.artifactBytes.toString()),
    payload = readNativeArtifact({
      version: envelope.version,
      format: envelope.format,
      hash: ir.artifactHash,
      sourceHash: ir.snapshotHash,
      bytes: stored.artifactBytes
    }),
    raw = z.object({ kind: z.literal('media'), observation: MediaObservationSchema }).parse(payload.raw)
  const sourceEpoch = (
    db.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(base.ref.entityType, base.ref.entityId) as
      { epoch: number } | undefined
  )?.epoch
  if (sourceEpoch === undefined) throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
  const artifactRows = () =>
      db
        .prepare(
          'SELECT id,payload_scope_key,body_payload_id,source_ir_payload_id,source_ir_hash,artifact_hash,availability FROM parser_artifacts WHERE revision_id=? ORDER BY id'
        )
        .all(base.revision.revision.id),
    retainedArtifacts = artifactRows()
  if (retainedArtifacts.length !== 1 || (retainedArtifacts[0] as { availability: string }).availability !== 'available')
    throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
  const artifactBinding = JSON.stringify(retainedArtifacts)
  freeze(ir)
  const assertCurrent = () => {
    assertRegisteredKnowledgeConnection(db, vaultId)
    if (getSqlite() !== db || access.policyStamp().epoch !== policy || !authorizedPayloadScope(grant())) throw new Error('RESTRICTED')
    if (JSON.stringify(artifactRows()) !== artifactBinding) throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
    const row = db
        .prepare('SELECT source_epoch,availability,content_hash FROM representation_revisions WHERE id=?')
        .get(base.revision.revision.id) as { source_epoch: number; availability: string; content_hash: string } | undefined,
      epoch = db
        .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
        .get(base.ref.entityType, base.ref.entityId) as { epoch: number } | undefined
    if (
      !row ||
      row.availability !== 'available' ||
      row.content_hash !== base.row.content_hash ||
      row.source_epoch !== base.row.source_epoch ||
      sourceEpoch !== epoch?.epoch
    )
      throw new Error('STALE_INPUT')
  }
  assertCurrent()
  const authority = Object.freeze(
    Object.defineProperty(Object.create(null), 'toJSON', {
      value() {
        throw new Error('HUMAN_MEDIA_CUE_NOT_SERIALIZABLE')
      }
    })
  ) as HumanMediaCueAuthority
  owners.set(authority, {
    ir,
    payload,
    observation: raw.observation,
    assertCurrent,
    operations: new Map(
      patches
        .filter((patch) => ['media_time', 'speaker_reference'].includes(patch.type))
        .map((patch) => [patch.operationId, payloadHash(JSON.stringify(patch))])
    )
  })
  return authority
}

export function assertHumanMediaCueCurrent(authority: HumanMediaCueAuthority): void {
  const owner = owners.get(authority)
  if (!owner) throw new Error('HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED')
  owner.assertCurrent()
}

/** Reacquire the same owner at a confirmed job boundary; a frozen JSON plan
 * carries IDs/intent, never a replacement for retained bytes or capability. */
export function captureFrozenHumanMediaCueAuthority(
  opened: OpenedRepresentationVault,
  actor: string,
  ref: SourceIR['rootRef'],
  revisionId: string,
  patches: readonly HealthPatch[]
) {
  if (!patches.some((patch) => ['media_time', 'speaker_reference'].includes(patch.type))) return undefined
  return opened.connection.transaction(() => {
    const revision = new RepresentationStore(opened).readSnapshotRevision(
        { vaultId: opened.vaultId, id: revisionId },
        authorizePreviewRevision(opened.connection, opened.vaultId, ref, revisionId, {
          access: createKnowledgeAccess(opened.connection, opened.vaultId)
        })
      ),
      row = opened.connection.prepare('SELECT content_hash,source_epoch FROM representation_revisions WHERE id=?').get(revisionId) as
        CueBase['row'] | undefined
    if (!row || !revision.sourceIR) throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
    const authority = captureHumanMediaCueAuthority(opened, actor, { ref, revision, row }, patches)
    for (const patch of patches)
      if (['media_time', 'speaker_reference'].includes(patch.type))
        authorizeHumanMediaCue(authority, revision.sourceIR, patch, patch.anchor)
    return authority
  })()
}

/** Verify this exact native cue, independent of its speaker confidence. Only
 * typed human time/person annotations can use this authority; machine status,
 * original text and original speaker/time are never promoted or rewritten. */
export function authorizeHumanMediaCue(
  authority: HumanMediaCueAuthority | undefined,
  ir: SourceIR,
  patch: HealthPatch,
  span: SourceSpanRef
) {
  const owner = authority && owners.get(authority)
  if (
    !owner ||
    owner.ir !== ir ||
    !['media_time', 'speaker_reference'].includes(patch.type) ||
    owner.operations.get(patch.operationId) !== payloadHash(JSON.stringify(patch))
  )
    throw new Error('HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED')
  owner.assertCurrent()
  const node = ir.nodes.find((node) => node.id === span.unitId),
    location = span.location
  if (
    !node ||
    node.id !== patch.anchor.unitId ||
    location.kind !== 'media' ||
    !['exact', 'unit'].includes(location.precision) ||
    span.revisionId !== patch.baseRevisionId ||
    !sameSource(span.rootRef, ir.rootRef) ||
    span.sourceSnapshotHash !== ir.snapshotHash ||
    !node.nativeRefs.some((ref) => isDeepStrictEqual(nativeIdentity(span), nativeIdentity(ref))) ||
    node.text === null
  )
    throw new Error('HUMAN_MEDIA_CUE_UNAVAILABLE')
  const matching = owner.payload.nodes.filter(
      (entry) =>
        entry.text === node.text &&
        isDeepStrictEqual(locationIdentity(entry.location as SourceSpanRef['location']), locationIdentity(location))
    ),
    observed = owner.observation.cues.filter(
      (cue) => cue.text === node.text && cue.startMs === location.startMs && cue.endMs === location.endMs
    ),
    represented = ir.nodes.filter(
      (entry) => entry.text === node.text && entry.nativeRefs.some((ref) => isDeepStrictEqual(clock(ref.location), clock(location)))
    )
  if (matching.length !== 1 || observed.length !== 1 || represented.length !== 1) throw new Error('HUMAN_MEDIA_CUE_AMBIGUOUS')
  const cue = observed[0],
    native = matching[0],
    issues = [
      ...native.issues,
      ...ir.issues.filter((issue) => issue.spans.some((ref) => ref.unitId === node.id)).map((issue) => issue.code)
    ],
    // Transcript accuracy is independent of the recorded cue and its clock.
    extra = issues.some(
      (code) =>
        /UNVERIFIED|UNKNOWN|INVALID|AMBIGUOUS/.test(code) &&
        !['MODEL_SPEAKER_UNVERIFIED', 'UTTERANCE_BOUNDARIES_NOT_SEMANTICALLY_VERIFIED', 'ASR_TRANSCRIPT_ACCURACY_UNVERIFIED'].includes(code)
    )
  if (
    cue.timePrecision !== 'segment' ||
    cue.key !== location.segmentId ||
    (cue.speaker?.ref ?? null) !== (location.speakerRef ?? null) ||
    (extra && location.validationStatus !== 'verified') ||
    (location.validationStatus !== 'verified' &&
      !(location.validationStatus === 'unverified' && cue.speaker?.basis === 'model' && issues.includes('MODEL_SPEAKER_UNVERIFIED')))
  )
    throw new Error('HUMAN_MEDIA_CUE_UNVERIFIED')
  if (span.textRange) createSourceTextMap(ir).resolve(span)
  return {
    cueHash: payloadHash(JSON.stringify({ sourceHash: ir.snapshotHash, clock: clock(location), text: node.text })),
    nativeRange: { startMs: location.startMs, endMs: location.endMs },
    originalSpeakerRef: location.speakerRef ?? null
  }
}
