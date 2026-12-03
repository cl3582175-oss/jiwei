import { z } from 'zod'
import { DomainIdSchema, ProseBoundaryPolicySchema } from '../../../shared/ragCore'

/** Configuration metadata only. Neither a family name nor a dataset ID admits
 * a parser, model, label or source; their actual owners verify those resources. */
export const ProseConfigurationSchema = z.strictObject({
  datasetVersionId: DomainIdSchema,
  locale: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/),
  abbreviations: z.array(z.string().min(1).max(64)).max(1024),
  groupSentences: z.number().int().min(1).max(64),
  merge: z.enum(['keep_structure', 'compatible_siblings'])
})
export type ProseConfiguration = z.infer<typeof ProseConfigurationSchema>

const documentFamilies = {
  pdf: 'pdf',
  docx: 'docx',
  doc: 'doc',
  md: 'markdown',
  html: 'html',
  epub: 'epub',
  image: 'document_image'
} as const
export const DocumentProseFamilySchema = z.enum(Object.values(documentFamilies))
export type DocumentProseFamily = z.infer<typeof DocumentProseFamilySchema>
export function documentProseFamily(format: string): DocumentProseFamily | null {
  return Object.hasOwn(documentFamilies, format) ? documentFamilies[format as keyof typeof documentFamilies] : null
}
export const DocumentProseConfigurationSchema = ProseConfigurationSchema.extend({ sourceFamily: DocumentProseFamilySchema })
export type DocumentProseConfiguration = z.infer<typeof DocumentProseConfigurationSchema>
export const DocumentProseConfigurationsSchema = z
  .array(DocumentProseConfigurationSchema)
  .max(Object.keys(documentFamilies).length)
  .refine((items) => new Set(items.map((item) => item.sourceFamily)).size === items.length, 'Duplicate document prose source family')
export const DocumentProsePoliciesSchema = z
  .array(ProseBoundaryPolicySchema)
  .min(1)
  .max(Object.keys(documentFamilies).length)
  .refine(
    (items) => items.every((item) => DocumentProseFamilySchema.safeParse(item.sourceFamily).success),
    'Ineligible document prose family'
  )
  .refine((items) => new Set(items.map((item) => item.sourceFamily)).size === items.length, 'Duplicate document prose policy family')
