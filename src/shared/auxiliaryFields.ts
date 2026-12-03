import { z } from 'zod'

/** Search/edit metadata remains attributed external data. These fields never
 * rewrite an original title, media clock, person reference or source fact. */
export const AuxiliaryFieldSchema = z.enum([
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
export type AuxiliaryField = z.infer<typeof AuxiliaryFieldSchema>
