import { OriginalAnchorSchema, OriginalLocationSchema, SourceSpanRefSchema, type OriginalAnchor, type SourceSpanRef } from './ragCore'

export const RETRIEVAL_EVALUATION_TOP_K = 8
export const RETRIEVAL_EVALUATION_METRIC = 'original-span-recall-at-8-v1'

/** Coordinate projection only. Main must prove the actual selected producer,
 * immutable original and live access. A partial native block/source has no
 * equivalent gold coordinate and must not be promoted to a whole record. */
export function originalRetrievalAnchor(input: SourceSpanRef): OriginalAnchor | null {
  const span = SourceSpanRefSchema.parse(input),
    schema = OriginalLocationSchema.options.find((option) => option.shape.kind.value === span.location.kind)
  if (!schema || span.textRange) return null
  const location = Object.fromEntries(
    Object.keys(schema.shape)
      .filter((key) => key in span.location)
      .map((key) => [key, span.location[key as keyof typeof span.location]])
  )
  if (location.kind === 'sheet' && typeof location.region === 'string') location.region = location.region.replaceAll('$', '')
  const parsed = OriginalAnchorSchema.safeParse({ rootRef: span.rootRef, originalHash: span.sourceSnapshotHash, location })
  return parsed.success ? parsed.data : null
}
