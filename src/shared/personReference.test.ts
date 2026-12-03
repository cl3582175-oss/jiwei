import { expect, it } from 'vitest'
import { SpeakerReferenceValueSchema } from './personReference'
import { SpeakerReferencePatchDetailsSchema } from './knowledgeSpeakerReference'
it('accepts only opaque profile-bound identity or an explicitly authored local label', () => {
  const person = {
    kind: 'person',
    personRef: { profileRef: '00000000-0000-7000-8000-000000000001', personId: 'person', creationRef: 'a'.repeat(64) }
  }
  expect(SpeakerReferenceValueSchema.parse(person)).toEqual(person)
  expect(SpeakerReferenceValueSchema.parse({ kind: 'label', label: ' Human label ' })).toEqual({ kind: 'label', label: 'Human label' })
  for (const extra of [{ name: 'copied profile name' }, { voiceprint: [1, 2] }, { centroid: [1, 2] }, { note: 'profile note' }])
    expect(SpeakerReferenceValueSchema.safeParse({ ...person, ...extra }).success).toBe(false)
  expect(SpeakerReferenceValueSchema.safeParse({ kind: 'label', label: ' ' }).success).toBe(false)
  expect('beforeHash' in SpeakerReferencePatchDetailsSchema.shape).toBe(false)
  expect(SpeakerReferencePatchDetailsSchema.shape.reference.safeParse(null).success).toBe(true)
})
