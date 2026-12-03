import type { Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { z } from 'zod'
import { healthInputs, type HealthInput } from '../../src/shared/knowledgeHealthSchemas'
import { DomainIdSchema, IndexCandidateReceiptSchema, Sha256Schema, SourceIRSchema, type SourceRef } from '../../src/shared/ragCore'
import type { ChangePreview, DraftView, HealthOutputs, HealthPatch, HealthResult, WorkPreview } from '../../src/shared/knowledgeHealth'
import type { StrategyBuildContext } from '../../src/shared/knowledgeStrategies'
import type { Job } from '../../src/shared/types'
import { mediaContentView } from '../../src/main/lib/mediaContent'

const pin = z.strictObject({ path: z.string().refine(isAbsolute), sha256: Sha256Schema })
export const SpeechRebaseInputSchema = z.strictObject({
  schemaVersion: z.literal('t074-speech-rebase-preparation-v1'),
  preparation: pin,
  candidateObservationInput: pin,
  candidateObservation: pin,
  existingMachine: pin.optional()
})
export const ExistingSpeechMachineSchema = z.strictObject({
  schemaVersion: z.literal('t074-existing-speech-machine-v1'),
  jobId: DomainIdSchema,
  revisionId: DomainIdSchema,
  parentRevisionId: DomainIdSchema,
  receipt: IndexCandidateReceiptSchema
})
export const speechHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export const speechDigest = (value: unknown) => speechHash(JSON.stringify(value))

export type SpeechCueMachine = Pick<Awaited<ReturnType<typeof speechMachine>>, 'ir' | 'units' | 'texts'>
type SpeechCue = {
  text: string
  segmentId: string | null
  startMs: number | null
  endMs: number | null
  timePrecision: 'segment' | 'unknown'
  precision: string
  validationStatus: string
  view: string
  speaker: { ref: string; basis: 'source' | 'model' } | null
  scene: { ref: string; basis: 'source' | 'model' } | null
}
function typedSpeechCues(machine: SpeechCueMachine) {
  const { ir, units, texts } = machine,
    reasons: string[] = [],
    cues: SpeechCue[] = [],
    metadata: { nodeId: string; role: 'root' | 'frames'; issueCodes: string[] }[] = [],
    unitById = new Map(units.map((unit) => [unit.unitId, unit])),
    bodyById = new Map(texts.map((body) => [body.unitId, body.text])),
    nodeById = new Map(ir.nodes.map((node) => [node.id, node])),
    media = mediaContentView(ir, units),
    issueCodes = (id: string) => ir.issues.filter((issue) => issue.spans.some((span) => span.unitId === id)).map((issue) => issue.code),
    roots = new Set<string>(),
    cueByNode = new Map<string, SpeechCue>(),
    auxiliaryOwners = new Set<string>()
  if (
    ir.formatFamily !== 'media' ||
    unitById.size !== units.length ||
    bodyById.size !== texts.length ||
    nodeById.size !== ir.nodes.length ||
    units.length !== ir.nodes.length ||
    texts.length !== units.length
  )
    reasons.push('SPEECH_TYPED_COMPLETE_MEDIA_REQUIRED')
  for (const node of ir.nodes) {
    const unit = unitById.get(node.id),
      ref = node.nativeRefs[0],
      location = ref?.location
    if (
      !unit ||
      !bodyById.has(node.id) ||
      node.nativeRefs.length !== 1 ||
      unit.nativeRefs.length !== 1 ||
      unit.orderedSpans.length !== 1 ||
      !equal(unit.nativeRefs[0], ref) ||
      !equal(unit.orderedSpans[0], ref) ||
      ref.unitId !== node.id ||
      !equal(ref.rootRef, ir.rootRef) ||
      ref.sourceSnapshotHash !== ir.snapshotHash ||
      unit.revisionId !== ref.revisionId ||
      unit.parent !== node.parentId ||
      unit.basis !== 'structure' ||
      !unit.enabled ||
      unit.manualConstraintRefs.length
    ) {
      reasons.push('SPEECH_TYPED_NODE_BINDING_REQUIRED:' + node.id)
      continue
    }
    const codes = issueCodes(node.id)
    if (media.metadataUnitIds.has(unit.unitId)) {
      if (
        node.text !== null ||
        !['', null].includes(bodyById.get(node.id) ?? null) ||
        node.kind !== 'media' ||
        node.cell ||
        node.field ||
        node.document ||
        node.mediaTimeOverride ||
        node.speakerReferenceOverride ||
        ref.textRange ||
        ref.view !== 'machine'
      ) {
        reasons.push('SPEECH_UNKNOWN_METADATA:' + node.id)
        continue
      }
      if (
        node.parentId === null &&
        unit.kind === 'section' &&
        location.kind === 'source' &&
        location.precision === 'source' &&
        location.validationStatus === 'verified' &&
        codes.every((code) => /^FRAME_ANALYSIS_(UNAVAILABLE|UNKNOWN)$/.test(code))
      ) {
        roots.add(node.id)
        metadata.push({ nodeId: node.id, role: 'root', issueCodes: codes })
        continue
      }
      const frameCodes = codes.filter((code) => /^FRAME_ANALYSIS_(UNAVAILABLE|UNKNOWN)$/.test(code))
      if (
        unit.kind === 'native_block' &&
        node.parentId !== null &&
        roots.has(node.parentId) &&
        location.kind === 'native' &&
        location.recordId === 'ability:frames' &&
        location.precision === 'unknown' &&
        location.validationStatus === 'unverified' &&
        frameCodes.length > 0 &&
        frameCodes.length === codes.length &&
        frameCodes.every((code) => issueCodes(node.parentId!).includes(code))
      ) {
        metadata.push({ nodeId: node.id, role: 'frames', issueCodes: codes })
        continue
      }
      reasons.push('SPEECH_UNKNOWN_METADATA:' + node.id)
      continue
    }
    if (
      unit.kind === 'media_segment' &&
      node.kind === 'media' &&
      node.parentId !== null &&
      roots.has(node.parentId) &&
      typeof node.text === 'string' &&
      bodyById.get(node.id) === node.text &&
      ['machine', 'original'].includes(ref.view) &&
      !node.cell &&
      !node.field &&
      !node.document &&
      !node.mediaTimeOverride &&
      !node.speakerReferenceOverride &&
      (location.kind === 'media' || (location.kind === 'native' && location.precision === 'unknown'))
    ) {
      if (location.kind === 'media' && (location.frame !== undefined || location.region !== undefined)) {
        reasons.push('SPEECH_NON_CUE_MEDIA_LOCATION:' + node.id)
        continue
      }
      const cue: SpeechCue = {
        text: node.text,
        segmentId: location.kind === 'media' ? (location.segmentId ?? null) : location.recordId,
        startMs: location.kind === 'media' ? location.startMs : null,
        endMs: location.kind === 'media' ? location.endMs : null,
        timePrecision: location.kind === 'media' ? 'segment' : 'unknown',
        precision: location.precision,
        validationStatus: location.validationStatus,
        view: ref.view,
        speaker: null,
        scene: null
      }
      if (location.kind === 'media' && location.speakerRef) cue.speaker = { ref: location.speakerRef, basis: 'source' }
      cues.push(cue)
      cueByNode.set(node.id, cue)
      continue
    }
    const auxiliary = location.kind === 'native' ? /^cue:(0|[1-9]\d*):(speaker|scene)$/.exec(location.recordId) : null
    const cueEntry = auxiliary ? [...cueByNode.entries()][Number(auxiliary[1])] : undefined
    const parent = cueEntry?.[1]
    if (
      unit.kind === 'field' &&
      node.kind === 'native' &&
      parent &&
      cueEntry &&
      auxiliary &&
      node.parentId !== null &&
      roots.has(node.parentId) &&
      ref.view === 'auxiliary' &&
      typeof node.text === 'string' &&
      bodyById.get(node.id) === node.text &&
      !node.cell &&
      !node.document &&
      !node.field &&
      !node.mediaTimeOverride &&
      !node.speakerReferenceOverride &&
      location.precision === 'unit'
    ) {
      const field = auxiliary[2] as 'speaker' | 'scene',
        model = codes.includes('MODEL_' + field.toUpperCase() + '_UNVERIFIED'),
        owner = unitById.get(cueEntry[0])!,
        relation = owner.relations.filter((relation) => relation.to.unitId === node.id),
        key = cueEntry[0] + ':' + field
      if (
        auxiliaryOwners.has(key) ||
        relation.length !== 1 ||
        relation[0].type !== 'requires_context' ||
        !equal(relation[0].from, nodeById.get(cueEntry[0])!.nativeRefs[0]) ||
        !equal(relation[0].to, ref) ||
        relation[0].basis !== (model ? 'model' : 'parser') ||
        relation[0].validationState !== (model ? 'suggested' : 'verified') ||
        location.validationStatus !== (model ? 'unverified' : 'verified') ||
        codes.some((code) => code !== 'MODEL_' + field.toUpperCase() + '_UNVERIFIED')
      ) {
        reasons.push('SPEECH_AUXILIARY_OWNER_REQUIRED:' + node.id)
        continue
      }
      auxiliaryOwners.add(key)
      if (parent[field] && parent[field]!.ref !== node.text) reasons.push('SPEECH_AUXILIARY_BINDING_CHANGED:' + node.id)
      else parent[field] = { ref: node.text, basis: model ? 'model' : 'source' }
      continue
    }
    reasons.push('SPEECH_UNCLASSIFIED_CONTENT:' + node.id)
  }
  if (roots.size !== 1 || !cues.length || metadata.filter((node) => node.role === 'frames').length > 1)
    reasons.push('SPEECH_TYPED_MEDIA_SHAPE_REQUIRED')
  if (new Set(cues.map((cue) => cue.segmentId)).size !== cues.length) reasons.push('SPEECH_CUE_ID_NOT_UNIQUE')
  return {
    root: ir.rootRef,
    originalHash: ir.snapshotHash,
    cues,
    metadata,
    reasonCodes: reasons,
    nodeCount: ir.nodes.length,
    nodeTextSequenceSha256: speechDigest(ir.nodes.map((node) => [node.kind, node.text])),
    warnings: ir.issues.map((issue) => ({ code: issue.code, severity: issue.severity, unitIds: issue.spans.map((span) => span.unitId) }))
  }
}
/** Cross-producer content comparison only. Typed frames capability metadata is
 * observed separately; no old digest, human correction or Main gate changes. */
export function compareSpeechMachineCues(baselineMachine: SpeechCueMachine, currentMachine: SpeechCueMachine) {
  const baseline = typedSpeechCues(baselineMachine),
    current = typedSpeechCues(currentMachine),
    reasonCodes = [...baseline.reasonCodes, ...current.reasonCodes]
  if (!equal(baseline.root, current.root) || baseline.originalHash !== current.originalHash) reasonCodes.push('SPEECH_CUE_ORIGINAL_CHANGED')
  if (!equal(baseline.cues, current.cues)) reasonCodes.push('SPEECH_COMPLETE_ORDERED_CUES_CHANGED')
  return {
    schemaVersion: 't074-typed-speech-cue-comparison-v1' as const,
    state: reasonCodes.length ? ('blocked' as const) : ('same_spoken_cues' as const),
    reasonCodes,
    baseline,
    current,
    metadataDelta: {
      framesBefore: baseline.metadata.filter((node) => node.role === 'frames').length,
      framesAfter: current.metadata.filter((node) => node.role === 'frames').length,
      allowedDifference: 'Only typed null root/frames capability placeholders; no generic null or unknown-node filtering.'
    },
    meaning: 'Complete ordered cue content and timing/attribution equality, not a new ASR accuracy or human-acceptance judgment.'
  }
}

// No source retry, saveDraft, remap/discard, provider, dataset or publication API.
export type SpeechOperation =
  | 'loadRepresentation'
  | 'releaseSourcePreview'
  | 'loadDraft'
  | 'datasetDetail'
  | 'loadParsingWorkspace'
  | 'strategyVersions'
  | 'strategyBuildContext'
  | 'parserCapabilities'
  | 'previewWork'
  | 'confirmWork'
  | 'workStatus'
  | 'prepareOverrideRebase'
  | 'overrideConflicts'
  | 'previewChange'
  | 'confirmChange'
export async function speechHealth<K extends SpeechOperation>(page: Page, operation: K, raw: HealthInput<K>): Promise<HealthOutputs[K]> {
  const result = await page.evaluate(
    async ({ operation, input }) => {
      const api = window.jiwei.knowledgeHealth as unknown as Record<string, (value: unknown) => Promise<HealthResult<unknown>>>
      return api[operation](input)
    },
    { operation, input: healthInputs[operation].parse(raw) }
  )
  if (!result.ok) throw new Error(result.error.code)
  return result.data as HealthOutputs[K]
}

export async function speechMachine(page: Page, ref: SourceRef, revisionId: string, view: 'machine' | 'corrected' = 'machine') {
  const value = await speechHealth(page, 'loadRepresentation', { ref, revisionId, view })
  try {
    if (
      !['available', 'partial'].includes(value.state) ||
      value.identity.kind !== 'immutable_revision' ||
      value.identity.revisionId !== revisionId ||
      value.revisionId !== revisionId ||
      !equal(value.ref, ref) ||
      !value.sourceIR ||
      !value.unitTexts ||
      value.units.nextCursor ||
      value.units.total.state !== 'known' ||
      value.units.total.value !== value.units.items.length
    )
      throw new Error('SPEECH_COMPLETE_IMMUTABLE_BODY_REQUIRED')
    const ir = SourceIRSchema.parse(value.sourceIR),
      units = value.units.items,
      texts = new Map(value.unitTexts.map((body) => [body.unitId, body.text]))
    if (
      !equal(ir.rootRef, ref) ||
      ir.snapshotHash !== value.identity.snapshotHash ||
      texts.size !== units.length ||
      value.unitTexts.length !== texts.size ||
      units.some((unit) => !texts.has(unit.unitId))
    )
      throw new Error('SPEECH_IMMUTABLE_IDENTITY_CHANGED')
    const multiset = (rows: unknown[]) => speechDigest(rows.map((row) => JSON.stringify(row)).sort())
    return {
      ir,
      units,
      texts: value.unitTexts,
      projections: value.projections,
      summary: {
        ref,
        revisionId,
        originalHash: ir.snapshotHash,
        sourceIRSha256: speechDigest(ir),
        unitsSha256: speechDigest([...units].sort((a, b) => a.unitId.localeCompare(b.unitId))),
        unitBodiesSha256: speechDigest([...texts].sort(([a], [b]) => a.localeCompare(b))),
        nodeCount: ir.nodes.length,
        unitCount: units.length,
        nodeTextSequenceSha256: speechDigest(ir.nodes.map((node) => [node.kind, node.text])),
        unitTextSequenceSha256: speechDigest(units.map((unit) => [unit.kind, texts.get(unit.unitId)])),
        nodeTextMultisetSha256: multiset(ir.nodes.map((node) => [node.kind, node.text])),
        unitTextMultisetSha256: multiset([...texts.values()])
      }
    }
  } finally {
    if (value.previewId) await speechHealth(page, 'releaseSourcePreview', { previewId: value.previewId })
  }
}
export async function speechRaw(page: Page, ref: SourceRef, revisionId: string) {
  const value = await speechHealth(page, 'loadRepresentation', { ref, revisionId, view: 'original' })
  try {
    if (
      value.identity.kind !== 'immutable_revision' ||
      value.identity.revisionId !== revisionId ||
      value.reading?.original.state !== 'available'
    )
      throw new Error('SPEECH_RAW_UNAVAILABLE')
    const bytes = Buffer.from(
        await page.evaluate(async (url) => {
          const response = await fetch(url)
          if (!response.ok) throw new Error('SPEECH_RAW_READ_FAILED')
          return [...new Uint8Array(await response.arrayBuffer())]
        }, value.reading.original.url)
      ),
      sha256 = speechHash(bytes)
    if (sha256 !== value.identity.snapshotHash || bytes.length !== value.reading.original.size) throw new Error('SPEECH_RAW_CHANGED')
    return { sha256, bytes: bytes.length }
  } finally {
    if (value.previewId) await speechHealth(page, 'releaseSourcePreview', { previewId: value.previewId })
  }
}

export function selectSpeechStrategy(context: StrategyBuildContext, ref: SourceRef, embeddingProfileId: string) {
  const choices = context.options.filter((option) => option.kind === 'registered')
  if (context.state !== 'ready' || context.sourceFamily !== 'media' || !equal(context.ref, ref) || choices.length !== 1)
    throw new Error('SPEECH_CURRENT_STRATEGY_NOT_UNIQUE')
  const option = choices[0],
    request = healthInputs.previewWork.parse(option.request)
  if (
    request.type !== 'reprocess' ||
    request.strategy !== 'registered' ||
    request.selection.type !== 'ids' ||
    !equal(request.selection.refs, [ref]) ||
    request.embeddingProfileId !== embeddingProfileId ||
    request.recipeId !== option.recipe.id ||
    request.parserProfileId !== option.recipe.parserProfileId ||
    option.recipe.embeddingProfileId !== embeddingProfileId ||
    context.sourceEpoch.state !== 'known' ||
    request.sourceEpoch !== context.sourceEpoch.value
  )
    throw new Error('SPEECH_CURRENT_STRATEGY_CHANGED')
  return { option, request }
}
export function assertSpeechPreview(preview: WorkPreview, request: HealthInput<'previewWork'>, ref: SourceRef, manifestId: string) {
  if (
    !equal(preview.work, request) ||
    !equal(preview.actualTargets, [ref]) ||
    preview.baseManifestId !== manifestId ||
    preview.unprocessed.length ||
    preview.evaluation ||
    preview.budgetScope !== 'projection' ||
    preview.budget.maxCost !== 0 ||
    preview.budget.currency !== 'USD' ||
    preview.budgetState !== 'within' ||
    preview.requiredCapabilities.some((capability) => capability.state !== 'available') ||
    !preview.authorizations.length ||
    preview.authorizations.some((auth) => auth.sink.type !== 'local' || auth.decision !== 'allowed' || !equal(auth.rootRef, ref))
  )
    throw new Error('SPEECH_LOCAL_PREVIEW_REQUIRED')
}
export function speechApprovedTarget(machine: Pick<Awaited<ReturnType<typeof speechMachine>>, 'ir' | 'texts'>, patch: HealthPatch) {
  if (patch.type !== 'text_correct') throw new Error('SPEECH_APPROVED_WORD_CORRECTION_REQUIRED')
  const nodes = machine.ir.nodes.filter((node) => typeof node.text === 'string' && speechHash(node.text) === patch.beforeHash),
    bodies = machine.texts.filter((body) => typeof body.text === 'string' && speechHash(body.text) === patch.beforeHash)
  if (
    !equal(machine.ir.rootRef, patch.anchor.rootRef) ||
    machine.ir.snapshotHash !== patch.anchor.sourceSnapshotHash ||
    nodes.length !== 1 ||
    bodies.length !== 1 ||
    (nodes[0].text!.match(/\bweightived\b/g) ?? []).length !== 1 ||
    machine.ir.nodes.filter((node) => node.text?.includes('weightived')).length !== 1 ||
    nodes[0].text!.replace(/\bweightived\b/, 'waived') !== patch.replacementText
  )
    throw new Error('SPEECH_ASR_CHANGED_OR_TARGET_NOT_UNIQUE')
  // Draft SourceSpanRef.unitId addresses the native SourceIR node. The
  // representation body's logical owner is a separate identity, even though
  // this WAV's current native recipe happens to give them the same value.
  return { text: nodes[0].text!, node: nodes[0], unitId: nodes[0].id, semanticUnitId: bodies[0].unitId }
}
export function assertSpeechRebase(draft: DraftView, old: DraftView, newRevisionId: string, targetNodeId: string) {
  if (
    old.patches.length !== 1 ||
    old.patches[0].type !== 'text_correct' ||
    draft.draftId === old.draftId ||
    draft.baseRevisionId !== newRevisionId ||
    draft.validity !== 'valid' ||
    draft.conflicts.length ||
    draft.rebase?.state !== 'ready' ||
    draft.rebase.discardedConstraintIds.length ||
    // T033 lists mapped source operations omitted from the adopted draft here;
    // retaining the complete approved operation requires none to be superseded.
    // The caller separately checks the full mapped source-constraint roster.
    draft.rebase.supersededConstraintIds.length ||
    draft.patches.length !== 1
  )
    throw new Error('SPEECH_REBASE_NOT_UNIQUELY_VALID')
  const previous = old.patches[0],
    patch = draft.patches[0]
  if (
    patch.type !== 'text_correct' ||
    patch.operationId !== previous.operationId ||
    patch.beforeHash !== previous.beforeHash ||
    patch.replacementText !== previous.replacementText ||
    patch.reason !== previous.reason ||
    patch.baseRevisionId !== newRevisionId ||
    patch.anchor.revisionId !== newRevisionId ||
    patch.targetSpan.revisionId !== newRevisionId ||
    patch.anchor.unitId !== targetNodeId ||
    patch.targetSpan.unitId !== targetNodeId ||
    !equal(patch.anchor.rootRef, previous.anchor.rootRef) ||
    patch.anchor.sourceSnapshotHash !== previous.anchor.sourceSnapshotHash
  )
    throw new Error('SPEECH_APPROVED_INTENT_CHANGED')
}
export function assertSpeechChange(preview: ChangePreview, draft: DraftView, replacement: string, embeddingProfileId: string) {
  if (
    preview.draftId !== draft.draftId ||
    preview.editSequence !== draft.editSequence ||
    preview.baseRevisionId !== draft.baseRevisionId ||
    preview.draftValidity !== 'valid' ||
    preview.rebase?.state !== 'ready' ||
    preview.impact.overrideConflicts.length ||
    !equal(preview.patches, draft.patches) ||
    preview.overrideChanges.length !== 1 ||
    preview.overrideChanges.some((item) => item.state !== 'mapped') ||
    preview.projectionChanges.state !== 'ready' ||
    !preview.plannedProjections.length ||
    preview.plannedProjections.some((projection) => projection.profileId !== embeddingProfileId) ||
    preview.encodingChanges.some((change) => change.state !== 'pending') ||
    !preview.logicalChanges.some((change) => change.afterText === replacement)
  )
    throw new Error('SPEECH_CORRECTION_PREVIEW_NOT_VALID')
}
/** A pending confirmation is first reconciled from its exact public key.
 * Missing/ambiguous ownership never grants another producer confirmation. */
export function recoverSpeechJob(jobs: readonly Job[], kind: string, key: string) {
  if (jobs.length >= 200) throw new Error('SPEECH_JOB_HISTORY_TRUNCATED')
  const matches = jobs.filter((job) => job.kind === kind && job.key === key)
  if (matches.length !== 1) throw new Error('SPEECH_CONFIRMATION_UNCERTAIN')
  return matches[0]
}
