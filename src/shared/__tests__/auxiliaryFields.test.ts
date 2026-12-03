import { expect, it } from 'vitest'

it('keeps existing auxiliary fields and admits explicit editable strategy metadata without changing native facts', async () => {
  const module = await import('../auxiliaryFields').catch(() => null)
  expect(module?.AuxiliaryFieldSchema).toBeDefined()
  for (const field of [
    'summary',
    'keywords',
    'description',
    'label',
    'title_path',
    'aliases',
    'applicable_objects',
    'common_questions',
    'temporal_context',
    'source_context'
  ])
    expect(module!.AuxiliaryFieldSchema.parse(field)).toBe(field)
  for (const nativeFact of ['speaker_reference', 'media_time', 'source_text', 'formula', 'permissions'])
    expect(module!.AuxiliaryFieldSchema.safeParse(nativeFact).success).toBe(false)
})
