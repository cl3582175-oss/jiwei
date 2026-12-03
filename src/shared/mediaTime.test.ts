import { expect, it } from 'vitest'
import { MediaTimeRangeSchema } from './mediaTime'
import { MediaTimePatchDetailsSchema } from './knowledgeMediaTime'
import { HumanMediaTimeSchema } from './ragCore'

it('keeps human time ranges finite and ordered without asserting an unproved media duration', () => {
  expect(MediaTimeRangeSchema.parse({ startMs: 100, endMs: 250 })).toEqual({ startMs: 100, endMs: 250 })
  for (const range of [
    { startMs: -1, endMs: 100 },
    { startMs: 101, endMs: 100 },
    { startMs: 0, endMs: Infinity },
    { startMs: NaN, endMs: 100 },
    { startMs: 0, endMs: 100, durationMs: 100 }
  ])
    expect(MediaTimeRangeSchema.safeParse(range).success).toBe(false)
  expect(MediaTimePatchDetailsSchema.shape.type.value).toBe('media_time')
  expect('beforeHash' in MediaTimePatchDetailsSchema.shape).toBe(false)
})

it('retains independent human and native time provenance and rejects speaker-profile data', () => {
  const overlay = {
    origin: 'human',
    range: { startMs: 110, endMs: 240 },
    nativeRange: { startMs: 100, endMs: 250 },
    segmentId: 'source-local-cue',
    sourceHash: 'a'.repeat(64),
    authorRef: 'reviewer',
    revisionId: '00000000-0000-7000-8000-000000000001',
    constraintRef: '00000000-0000-7000-8000-000000000002'
  }
  expect(HumanMediaTimeSchema.parse(overlay)).toEqual(overlay)
  expect(HumanMediaTimeSchema.safeParse({ ...overlay, voiceprint: [1, 2, 3] }).success).toBe(false)
  expect(HumanMediaTimeSchema.safeParse({ ...overlay, origin: 'machine' }).success).toBe(false)
})
