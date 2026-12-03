import { createHash } from 'node:crypto'
import type {
  EmbeddingProfile,
  NativeCellFields,
  NativeCellFieldName,
  RetrievalProjection,
  SemanticUnit,
  SourceSpanRef
} from '@shared/ragCore'
import type { LogicalContentLayout } from '../../lib/logicalContent'
import { encodedNativeCellField, nativeCellRefKey, serializeNativeCellField } from '../../lib/nativeCellFields'
import { serializeEmbeddingInput } from './tokenizer'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** One canonical source for field slots, shared by construction and persistence.
 * A matching literal in a title is never an encoded native-field content slot. */
export function projectionContext(layout: LogicalContentLayout, members: readonly SemanticUnit[], contextRefs: SourceSpanRef[]) {
  const contextFields = [
      ...new Map(
        contextRefs
          .flatMap((ref) => layout.nativeCellFieldsByRef.get(nativeCellRefKey(ref)) ?? [])
          .map((item) => [nativeCellRefKey(item.nativeRef), item])
      ).values()
    ],
    metadata = [
      ...new Set(members.flatMap((member) => member.auxiliary ?? []).map((item) => `${item.origin} ${item.field}: ${item.value}`))
    ].join('\n'),
    context = [
      layout.content(layout.partsFor(contextRefs, true)),
      ...(metadata ? [`metadata:\n${metadata}`] : []),
      ...(contextFields.length ? [`native_cell_fields:\n${contextFields.map((item) => serializeNativeCellField(item)).join('\n')}`] : [])
    ]
      .filter(Boolean)
      .join('\n\n')
  return { context, contextFields }
}
export function serializeProjectionInput(
  profile: EmbeddingProfile,
  title: string,
  context: string,
  contextRefs: SourceSpanRef[],
  text: string,
  native?: { item: NativeCellFields; fields: NativeCellFieldName[] }
) {
  const content = native ? `native_cell_fields:\n${serializeNativeCellField(native.item, native.fields)}` : text,
    serialized = serializeEmbeddingInput(
      profile,
      'doc',
      !profile.contextTemplate && context ? `context:\n${context}\n\ncontent:\n${content}` : content,
      title,
      profile.contextTemplate ? context : ''
    )
  return {
    ...serialized,
    representationContextHash: hash({
      title,
      contextRefs,
      context,
      ...(native ? { nativeRef: native.item.nativeRef, fields: native.fields } : {})
    })
  }
}
export function reconstructNativeProjectionInput(
  layout: LogicalContentLayout,
  projection: RetrievalProjection,
  profile: EmbeddingProfile,
  title: string
) {
  const members = (projection.supportGroup?.semanticUnitIds ?? [projection.semanticUnitId]).map((id) => layout.byId.get(id)!),
    { context, contextFields } = projectionContext(layout, members, projection.contextRefs),
    native = projection.nativeFieldContent,
    field = native ? layout.nativeCellFieldsByRef.get(nativeCellRefKey(native.nativeRef)) : undefined
  if (native && !field) throw new Error('PROJECTION_NATIVE_FIELD_INPUT_MISMATCH')
  // Descriptors certify actual serialized slots, not any occurrence of the
  // same JSON in a title/body. Preserve multiplicity: a copied descriptor is
  // only valid when the canonical slots really encode that value twice.
  const expected = [
      ...(native && field ? [encodedNativeCellField(field, native.fields)] : []),
      ...contextFields.map((item) => encodedNativeCellField(item))
    ],
    descriptors = (items: NonNullable<RetrievalProjection['encodedNativeFields']>) =>
      items.map((item) => JSON.stringify([item.nativeRef, item.fields, item.valuesHash])).sort()
  if (JSON.stringify(descriptors(expected)) !== JSON.stringify(descriptors(projection.encodedNativeFields ?? [])))
    throw new Error('PROJECTION_NATIVE_FIELD_INPUT_MISMATCH')
  return serializeProjectionInput(
    profile,
    title,
    context,
    projection.contextRefs,
    native ? '' : layout.content(layout.partsFor(projection.orderedSourceSpans)),
    native && field ? { item: field, fields: native.fields } : undefined
  )
}
