import { z } from 'zod'
import {
  createNativeSnapshotArtifact,
  NativeIRContextSchema,
  nativeHash,
  type NativeDocumentArtifact,
  type NativeIRContext,
  type NativeNode,
  type NativeParseOptions
} from './nativeDocument'
import { nativeSemanticUnits, type NativeSemanticStructure } from './nativeSemantic'
import { mediaContentView } from '../../lib/mediaContent'

const reference = z.strictObject({ ref: z.string().min(1).max(64), basis: z.enum(['source', 'model']) })
const cueSchema = z
  .strictObject({
    key: z.string().min(1).max(64),
    text: z.string(),
    startMs: z.number().finite().nonnegative().nullable(),
    endMs: z.number().finite().nonnegative().nullable(),
    timePrecision: z.enum(['segment', 'unknown']),
    speaker: reference.optional(),
    scene: reference.optional()
  })
  .superRefine((cue, ctx) => {
    if (
      cue.timePrecision === 'segment'
        ? cue.startMs === null || cue.endMs === null || cue.endMs < cue.startMs
        : cue.startMs !== null || cue.endMs !== null
    )
      ctx.addIssue({ code: 'custom', message: 'MEDIA_ALIGNMENT_INVALID' })
  })
const ability = z.enum(['available', 'unavailable', 'unknown'])
const waveContainer = z
  .strictObject({
    version: z.literal('wave-container-v1'),
    container: z.literal('RIFF/WAVE'),
    audioOnly: z.literal(true),
    encoding: z.enum(['pcm', 'ieee_float']),
    audioFormat: z.union([z.literal(1), z.literal(3)]),
    channels: z.number().int().positive().max(65535),
    sampleRate: z.number().int().positive().max(0xffffffff),
    sampleWidthBytes: z.number().int().positive().max(8),
    frames: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    durationMs: z.number().finite().positive(),
    dataOffset: z
      .number()
      .int()
      .min(44)
      .max(0xffffffff + 8),
    dataBytes: z.number().int().positive().max(0xffffffff)
  })
  .refine(
    (wave) =>
      wave.encoding === (wave.audioFormat === 1 ? 'pcm' : 'ieee_float') &&
      (wave.audioFormat === 1 ? [1, 2, 3, 4] : [4, 8]).includes(wave.sampleWidthBytes) &&
      wave.dataBytes === wave.frames * wave.channels * wave.sampleWidthBytes &&
      wave.durationMs === (wave.frames * 1000) / wave.sampleRate,
    'MEDIA_ORIGINAL_CONTAINER_INVALID'
  )
export function validateMediaOptions(options: NativeParseOptions): NativeIRContext {
  if (
    options.nativeArtifact !== true ||
    options.mediaStructure !== true ||
    options.codeStructure !== undefined ||
    options.tableStructure !== undefined ||
    options.documentStructure !== undefined
  )
    throw new Error('NATIVE_PROTOCOL_OPTIONS_INVALID')
  if (!options.sourceIRContext) throw new Error('NATIVE_MEDIA_CONTEXT_REQUIRED')
  const context = NativeIRContextSchema.parse(options.sourceIRContext)
  if (context.rootRef.entityType !== 'source') throw new Error('NATIVE_MEDIA_SOURCE_REQUIRED')
  return context
}
export const MediaObservationSchema = z.strictObject({
  origin: z.enum(['asr', 'subtitles']),
  engine: z.strictObject({ name: z.string().min(1).max(200), version: z.string().min(1).max(200) }),
  capabilities: z.strictObject({
    audio: ability,
    transcript: ability,
    frames: z.enum(['available', 'unavailable', 'unknown', 'not_applicable'])
  }),
  originalContainer: z
    .strictObject({
      snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
      bytes: z
        .number()
        .int()
        .positive()
        .max(0xffffffff + 8),
      wave: waveContainer
    })
    .optional(),
  cues: z.array(cueSchema).max(90000)
})

/** Original bytes and bounded observed data only; this does not run or attest an ASR model. */
export function createMediaArtifact(source: Uint8Array, input: unknown) {
  return createMediaSnapshotArtifact(nativeHash(source), input)
}
/** The caller must obtain this digest from the actual original owner or full stream. Data only. */
export function createMediaSnapshotArtifact(snapshotHash: string, input: unknown) {
  z.string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(snapshotHash)
  const observation = MediaObservationSchema.parse(input),
    nodes: NativeNode[] = [],
    structure: NativeSemanticStructure = { units: [], links: [] }
  if (
    observation.originalContainer &&
    (observation.originalContainer.snapshotHash !== snapshotHash ||
      observation.originalContainer.wave.dataOffset + observation.originalContainer.wave.dataBytes > observation.originalContainer.bytes)
  )
    throw new Error('MEDIA_ORIGINAL_CONTAINER_MISMATCH')
  if ((observation.capabilities.frames === 'not_applicable') !== !!observation.originalContainer)
    throw new Error('MEDIA_CAPABILITY_INPUT_CONFLICT')
  if (new Set(observation.cues.map((cue) => cue.key)).size !== observation.cues.length) throw new Error('NATIVE_NODE_IDENTITY_AMBIGUOUS')
  if (observation.capabilities.transcript !== 'available' && observation.cues.length) throw new Error('MEDIA_CAPABILITY_INPUT_CONFLICT')
  const rootIssues = []
  for (const [name, state] of Object.entries(observation.capabilities)) {
    if (state !== 'available' && state !== 'not_applicable')
      rootIssues.push((name === 'frames' ? 'FRAME_ANALYSIS' : name.toUpperCase()) + '_' + state.toUpperCase())
  }
  const append = (
    node: NativeNode,
    kind: NativeSemanticStructure['units'][number]['kind'],
    projectionRole?: NativeSemanticStructure['units'][number]['projectionRole']
  ) => {
    if (nodes.length >= 100000) throw new Error('NATIVE_MEDIA_RESOURCE_LIMIT')
    nodes.push(node)
    structure.units.push({ key: node.key, kind, ...(projectionRole ? { projectionRole } : {}) })
  }
  append(
    {
      key: 'media',
      parent: null,
      kind: 'media',
      text: null,
      view: observation.origin === 'subtitles' ? 'original' : 'machine',
      location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
      issues: rootIssues
    },
    'section',
    'navigation'
  )
  for (const [ability, state] of Object.entries(observation.capabilities)) {
    if (state === 'available' || state === 'not_applicable') continue
    const reason = (ability === 'frames' ? 'FRAME_ANALYSIS' : ability.toUpperCase()) + '_' + state.toUpperCase()
    append(
      {
        key: 'ability:' + ability,
        parent: 'media',
        kind: 'media',
        text: null,
        view: 'machine',
        location: { kind: 'native', recordId: 'ability:' + ability, precision: 'unknown', validationStatus: 'unverified' },
        issues: [reason],
        unavailable: state === 'unavailable'
      },
      'native_block',
      'navigation'
    )
  }
  for (const [index, cue] of observation.cues.entries()) {
    const key = 'cue:' + index,
      timed = cue.timePrecision === 'segment',
      issues = ['UTTERANCE_BOUNDARIES_NOT_SEMANTICALLY_VERIFIED']
    if (!timed) issues.push('MEDIA_TIME_ALIGNMENT_UNKNOWN')
    if (observation.origin === 'asr') issues.push('ASR_TRANSCRIPT_ACCURACY_UNVERIFIED')
    if (!cue.speaker) issues.push('SPEAKER_UNAVAILABLE')
    if (!cue.scene) issues.push('SCENE_UNAVAILABLE')
    if (cue.speaker?.basis === 'model') issues.push('MODEL_SPEAKER_UNVERIFIED')
    if (cue.scene?.basis === 'model') issues.push('MODEL_SCENE_UNVERIFIED')
    append(
      {
        key,
        parent: 'media',
        kind: 'media',
        text: cue.text,
        view: observation.origin === 'subtitles' ? 'original' : 'machine',
        issues,
        location: timed
          ? {
              kind: 'media',
              startMs: cue.startMs!,
              endMs: cue.endMs!,
              segmentId: cue.key,
              ...(cue.speaker ? { speakerRef: cue.speaker.ref } : {}),
              precision: 'unit',
              validationStatus: cue.speaker?.basis === 'model' ? 'unverified' : 'verified'
            }
          : { kind: 'native', recordId: cue.key, precision: 'unknown', validationStatus: 'unverified' }
      },
      'media_segment'
    )
    for (const [name, value] of [
      ['speaker', cue.speaker],
      ['scene', cue.scene]
    ] as const) {
      if (!value) continue
      const fieldKey = key + ':' + name
      append(
        {
          key: fieldKey,
          parent: 'media',
          kind: 'native',
          text: value.ref,
          view: 'auxiliary',
          location: {
            kind: 'native',
            recordId: fieldKey,
            precision: 'unit',
            validationStatus: value.basis === 'model' ? 'unverified' : 'verified'
          },
          issues: value.basis === 'model' ? ['MODEL_' + name.toUpperCase() + '_UNVERIFIED'] : []
        },
        'field'
      )
      structure.links.push({
        from: key,
        to: fieldKey,
        type: 'requires_context',
        basis: value.basis === 'model' ? 'model' : 'parser',
        validationState: value.basis === 'model' ? 'suggested' : 'verified'
      })
    }
  }
  return createNativeSnapshotArtifact('media', snapshotHash, { name: 'jiwei-media-input', version: 'native-v2' }, nodes, {
    kind: 'media',
    observation,
    structure,
    basis: 'Observed cue records and actual available timing only; no time/character window segmentation or word alignment assertion'
  })
}
export function buildMediaUnits(artifact: NativeDocumentArtifact, context: NativeIRContext) {
  if (artifact.format !== 'media' || context.rootRef.entityType !== 'source') throw new Error('NATIVE_MEDIA_SOURCE_REQUIRED')
  // Reading older artifacts stays possible. Only media-owned issue semantics
  // change here; other native families retain their existing coverage policy.
  const result = nativeSemanticUnits(artifact, context),
    body = mediaContentView(result.sourceIR, result.semanticUnits)
  result.semanticUnits = result.semanticUnits.map((unit) =>
    body.metadataUnitIds.has(unit.unitId) && unit.projectionRole === undefined ? { ...unit, projectionRole: 'navigation' } : unit
  )
  result.sourceIR.contentInventory = body.inventory
  // expected remains unknown; real unavailable audio/transcript/video abilities
  // remain in unavailable, and actual timing/content uncertainty remains unknown.
  return result
}
