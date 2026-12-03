import { expect, it } from 'vitest'
import type { DraftView, HealthPatch } from '../../src/shared/knowledgeHealth'
import type { SourceIR, SourceSpanRef } from '../../src/shared/ragCore'
import type { Job } from '../../src/shared/types'
import type { StrategyBuildContext } from '../../src/shared/knowledgeStrategies'
import {
  assertSpeechRebase,
  compareSpeechMachineCues,
  recoverSpeechJob,
  selectSpeechStrategy,
  speechApprovedTarget,
  speechHash
} from './realQualitySpeechRebase'
import { buildMediaUnits, createMediaSnapshotArtifact } from '../../src/main/services/parsers/mediaUnits'
import { v7 as uuidv7 } from 'uuid'

const before = 'The retention for speech 17 a 13 days approval is not weightived by calibration.',
  replacement = 'The retention for speech 17 a 13 days approval is not waived by calibration.',
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'wav' },
  span = (revisionId: string, unitId: string) =>
    ({ rootRef: ref, sourceSnapshotHash: 'a'.repeat(64), revisionId, unitId }) as SourceSpanRef,
  patch: HealthPatch = {
    type: 'text_correct',
    operationId: 'approved',
    baseRevisionId: 'old',
    anchor: span('old', 'old-unit'),
    targetSpan: span('old', 'old-unit'),
    beforeHash: speechHash(before),
    replacementText: replacement,
    reason: 'HUMAN_CORRECTION'
  },
  machine = (texts: string[]) => ({
    ir: {
      rootRef: ref,
      snapshotHash: 'a'.repeat(64),
      nodes: texts.map((text, index) => ({ id: 'native-node-' + index, text }))
    } as SourceIR,
    texts: texts.map((text, index) => ({ unitId: 'logical-unit-' + index, text }))
  }),
  oldDraft = { draftId: 'old-draft', baseRevisionId: 'old', constraintIds: ['old-constraint'], patches: [patch] } as DraftView,
  adopted = (): DraftView => ({
    draftId: 'new-draft',
    ref,
    baseRevisionId: 'new',
    editSequence: 1,
    constraintIds: ['new-constraint'],
    affectedUnitIds: ['logical-unit-0'],
    validity: 'valid',
    conflicts: [],
    rebase: {
      rebaseId: 'rebase',
      version: 0,
      currentVersion: 0,
      state: 'ready',
      reasonCode: null,
      discardedConstraintIds: [],
      supersededConstraintIds: []
    },
    patches: [{ ...patch, baseRevisionId: 'new', anchor: span('new', 'native-node-0'), targetSpan: span('new', 'native-node-0') }],
    canUndo: false,
    canRedo: false
  })

it('accepts only the original approved whole sentence with one unique erroneous word and target', () => {
  const target = speechApprovedTarget(machine([before]), patch)
  expect(target.unitId).toBe('native-node-0')
  expect(target.semanticUnitId).toBe('logical-unit-0')
  for (const texts of [[before, before], [before.replace('13', '30')], [replacement]])
    expect(() => speechApprovedTarget(machine(texts), patch)).toThrow('SPEECH_ASR_CHANGED_OR_TARGET_NOT_UNIQUE')
  expect(() => speechApprovedTarget(machine([before]), { ...patch, replacementText: replacement.replace('13', '30') })).toThrow(
    'SPEECH_ASR_CHANGED_OR_TARGET_NOT_UNIQUE'
  )
})

it('preserves approved intent while binding the unique mapped target to the new immutable revision', () => {
  expect(() => assertSpeechRebase(adopted(), oldDraft, 'new', 'native-node-0')).not.toThrow()
  const changed = adopted()
  changed.patches[0] = { ...changed.patches[0], beforeHash: speechHash('changed ASR') }
  expect(() => assertSpeechRebase(changed, oldDraft, 'new', 'native-node-0')).toThrow('SPEECH_APPROVED_INTENT_CHANGED')
  expect(() => assertSpeechRebase(adopted(), oldDraft, 'new', 'logical-unit-0')).toThrow('SPEECH_APPROVED_INTENT_CHANGED')
})

it('stops on conflict, discarded or superseded intent, or reuse of the old draft instead of bypassing T033', () => {
  for (const mutate of [
    (draft: DraftView) => {
      draft.validity = 'conflicted'
    },
    (draft: DraftView) => {
      draft.rebase!.discardedConstraintIds = ['old-constraint']
    },
    (draft: DraftView) => {
      draft.rebase!.supersededConstraintIds = ['old-constraint']
    },
    (draft: DraftView) => {
      draft.draftId = oldDraft.draftId
    }
  ]) {
    const draft = adopted()
    mutate(draft)
    expect(() => assertSpeechRebase(draft, oldDraft, 'new', 'native-node-0')).toThrow('SPEECH_REBASE_NOT_UNIQUELY_VALID')
  }
})

it('recovers only an exact unique public confirmation job and never treats uncertainty as a retry grant', () => {
  const job = { id: 'actual-job', kind: 'knowledge.reprocess', key: 'strategy:preview' } as Job
  expect(recoverSpeechJob([job], job.kind, job.key!)).toBe(job)
  for (const jobs of [[], [job, { ...job, id: 'duplicate' }]])
    expect(() => recoverSpeechJob(jobs, job.kind, job.key!)).toThrow('SPEECH_CONFIRMATION_UNCERTAIN')
  expect(() =>
    recoverSpeechJob(
      Array.from({ length: 200 }, () => job),
      job.kind,
      job.key!
    )
  ).toThrow('SPEECH_JOB_HISTORY_TRUNCATED')
})

it('copies only the unique current registered WAV strategy and keeps the original embedding profile', () => {
  const parser = '01900000-0000-7000-8000-000300000001',
    recipe = '01900000-0000-7000-8000-000300000002',
    embedding = '01900000-0000-7000-8000-000300000003',
    context: StrategyBuildContext = {
      ref,
      state: 'ready',
      sourceFamily: 'media',
      sourceEpoch: { state: 'known', value: 1 },
      reasonCodes: [],
      options: [
        {
          id: recipe,
          kind: 'registered',
          recipe: {
            state: 'available',
            id: recipe,
            hash: 'a'.repeat(64),
            algorithm: 'media-structure',
            version: 2,
            parserProfileId: parser,
            embeddingProfileId: embedding,
            semanticSourceFamilies: []
          },
          request: {
            type: 'reprocess',
            selection: { type: 'ids', refs: [ref] },
            stages: ['parse', 'semantic_units', 'projection', 'lexical_index', 'vector_index'],
            parserProfileId: parser,
            recipeId: recipe,
            strategy: 'registered',
            embeddingProfileId: embedding,
            sourceEpoch: 1,
            constraintPolicy: 'require_unique_mapping'
          }
        }
      ]
    }
  expect(selectSpeechStrategy(context, ref, embedding).request).toEqual(context.options[0].request)
  expect(() => selectSpeechStrategy(context, ref, parser)).toThrow('SPEECH_CURRENT_STRATEGY_CHANGED')
  context.options.push(context.options[0])
  expect(() => selectSpeechStrategy(context, ref, embedding)).toThrow('SPEECH_CURRENT_STRATEGY_NOT_UNIQUE')
})

const cueMachine = (
  frames: 'unavailable' | 'not_applicable',
  texts = [before],
  attribution: {
    speaker?: { ref: string; basis: 'source' | 'model' }
    scene?: { ref: string; basis: 'source' | 'model' }
  } = {}
) => {
  const originalContainer = {
    snapshotHash: 'a'.repeat(64),
    bytes: 48,
    wave: {
      version: 'wave-container-v1',
      container: 'RIFF/WAVE',
      audioOnly: true,
      encoding: 'pcm',
      audioFormat: 1,
      channels: 1,
      sampleRate: 1000,
      sampleWidthBytes: 2,
      frames: 2,
      durationMs: 2,
      dataOffset: 44,
      dataBytes: 4
    }
  }
  const artifact = createMediaSnapshotArtifact('a'.repeat(64), {
    origin: 'asr',
    engine: { name: 'fixture-asr', version: 'fixture-v1' },
    capabilities: { audio: 'available', transcript: 'available', frames },
    ...(frames === 'not_applicable' ? { originalContainer } : {}),
    cues: texts.map((text, index) => ({
      key: 'asr:' + index,
      text,
      startMs: index * 10,
      endMs: index * 10 + 5,
      timePrecision: 'segment',
      ...attribution
    }))
  })
  const value = buildMediaUnits(artifact, { rootRef: ref, snapshotHash: 'a'.repeat(64), parserProfileId: uuidv7(), revisionId: uuidv7() })
  return {
    ir: value.sourceIR,
    units: value.semanticUnits,
    texts: value.semanticUnits.map((unit) => ({
      unitId: unit.unitId,
      text: value.sourceIR.nodes.find((node) => node.id === unit.unitId)!.text ?? ''
    }))
  }
}

it('accepts complete unchanged spoken cues when only the typed unavailable-frames placeholder disappears', () => {
  const baseline = cueMachine('unavailable'),
    current = cueMachine('not_applicable'),
    frozen = JSON.stringify(baseline)
  expect(baseline.ir.nodes).toHaveLength(3)
  expect(current.ir.nodes).toHaveLength(2)
  const value = compareSpeechMachineCues(baseline, current)
  expect(value.state).toBe('same_spoken_cues')
  expect(value.baseline.cues).toEqual([
    {
      text: before,
      segmentId: 'asr:0',
      startMs: 0,
      endMs: 5,
      timePrecision: 'segment',
      precision: 'unit',
      validationStatus: 'verified',
      view: 'machine',
      speaker: null,
      scene: null
    }
  ])
  expect(value.metadataDelta.framesBefore).toBe(1)
  expect(value.metadataDelta.framesAfter).toBe(0)
  expect(JSON.stringify(baseline)).toBe(frozen)
})

it('rejects changes to any non-target cue, exact whitespace, order, timing, or speaker identity', () => {
  const baseline = cueMachine('unavailable', [before, 'SECOND_FACT'])
  for (const texts of [
    [before, 'CHANGED_FACT'],
    [before + ' ', 'SECOND_FACT'],
    ['SECOND_FACT', before]
  ])
    expect(compareSpeechMachineCues(baseline, cueMachine('not_applicable', texts)).state).toBe('blocked')
  for (const field of ['startMs', 'endMs', 'segmentId', 'speakerRef'] as const) {
    const current = cueMachine('not_applicable', [before, 'SECOND_FACT'])
    const node = current.ir.nodes.find((node) => node.text === 'SECOND_FACT')!,
      location = node.nativeRefs[0].location
    if (location.kind !== 'media') throw new Error('fixture media location missing')
    Object.assign(location, { [field]: field === 'segmentId' || field === 'speakerRef' ? 'different' : 123 })
    expect(compareSpeechMachineCues(baseline, current).state).toBe('blocked')
  }
})

it.each(['source', 'model'] as const)('preserves correctly linked complete speaker and scene references from %s', (basis) => {
  const attribution = { speaker: { ref: 'speaker-A', basis }, scene: { ref: 'scene-A', basis } }
  const baseline = cueMachine('unavailable', [before], attribution),
    current = cueMachine('not_applicable', [before], attribution)
  const comparison = compareSpeechMachineCues(baseline, current)
  expect(comparison.state).toBe('same_spoken_cues')
  expect(comparison.current.cues[0]).toMatchObject(attribution)
  const changed = cueMachine('not_applicable', [before], { ...attribution, scene: { ref: 'scene-B', basis } })
  expect(compareSpeechMachineCues(baseline, changed).state).toBe('blocked')
  const broken = cueMachine('not_applicable', [before], attribution)
  broken.units.find((unit) => unit.kind === 'media_segment')!.relations = []
  expect(compareSpeechMachineCues(baseline, broken).state).toBe('blocked')
})

it('rejects non-cue media properties and internally consistent but unsupported auxiliary locator claims', () => {
  const baseline = cueMachine('unavailable')
  const frame = cueMachine('not_applicable')
  for (const span of [frame.ir.nodes[1].nativeRefs[0], frame.units[1].nativeRefs[0], frame.units[1].orderedSpans[0]])
    Object.assign(span.location, { frame: 4 })
  expect(compareSpeechMachineCues(baseline, frame).state).toBe('blocked')
  const attribution = { scene: { ref: 'scene-A', basis: 'source' as const } }
  for (const change of [{ precision: 'unknown' }, { validationStatus: 'unverified' }]) {
    const current = cueMachine('not_applicable', [before], attribution)
    const node = current.ir.nodes.find((node) => node.nativeRefs[0].view === 'auxiliary')!
    const unit = current.units.find((unit) => unit.unitId === node.id)!
    const relations = current.units.flatMap((unit) => unit.relations).filter((relation) => relation.to.unitId === node.id)
    for (const span of [node.nativeRefs[0], unit.nativeRefs[0], unit.orderedSpans[0], ...relations.map((relation) => relation.to)])
      Object.assign(span.location, change)
    expect(compareSpeechMachineCues(cueMachine('unavailable', [before], attribution), current).state).toBe('blocked')
  }
  for (const override of [
    { mediaTimeOverride: { startMs: 0, endMs: 5 } },
    { speakerReferenceOverride: { kind: 'label', label: 'unapproved' } }
  ]) {
    const current = cueMachine('not_applicable', [before], attribution)
    Object.assign(
      current.ir.nodes.find((node) => node.nativeRefs[0].view === 'auxiliary')!,
      override
    )
    expect(compareSpeechMachineCues(cueMachine('unavailable', [before], attribution), current).state).toBe('blocked')
  }
})

it('does not discard unknown null nodes, forged navigation metadata, or a null spoken body', () => {
  const baseline = cueMachine('unavailable')
  const unknown = cueMachine('unavailable'),
    frame = unknown.ir.nodes.find((node) => node.nativeRefs[0].location.kind === 'native')!
  Object.assign(frame.nativeRefs[0].location, { recordId: 'ability:unknown' })
  expect(compareSpeechMachineCues(baseline, unknown).state).toBe('blocked')
  const forged = cueMachine('unavailable')
  forged.ir.issues = forged.ir.issues.filter((issue) => !issue.code.startsWith('FRAME_ANALYSIS_'))
  expect(compareSpeechMachineCues(baseline, forged).state).toBe('blocked')
  const missing = cueMachine('not_applicable')
  missing.ir.nodes.find((node) => node.text === before)!.text = null
  expect(compareSpeechMachineCues(baseline, missing).state).toBe('blocked')
})
