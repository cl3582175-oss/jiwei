import { performance } from 'node:perf_hooks'
import { v7 as uuidv7 } from 'uuid'
import {
  EmbeddingProfileSchema,
  ProjectionBuildResultSchema,
  RetrievalProjectionSchema,
  type EmbeddingProfile,
  type ProjectionBuildResult,
  type RetrievalProjection,
  type SourceIR,
  type SourceSpanRef,
  type SemanticUnit,
  type NativeCellFields,
  type NativeCellFieldName
} from '../../../shared/ragCore'
import { createLogicalContentLayout, type LogicalPart as Part } from '../../lib/logicalContent'
import { nativeCellFieldNames, nativeCellRefKey, encodedNativeCellField } from '../../lib/nativeCellFields'
import { projectionContext, serializeProjectionInput } from './projectionSerialization'
import { isRequiredReadRelation } from './requiredReadRelations'
import { canCountEmbeddingInput, countEmbeddingInput, type CountedEmbeddingInput, type ExactTokenCounter } from './tokenizer'

export interface ProjectionRequest {
  sourceIR: SourceIR
  semanticUnits: readonly SemanticUnit[]
  profile: EmbeddingProfile
  revisionId: string
  recipeId: string
  sourceEpoch: number
  policyEpoch: number
  title: string
}
export interface ProjectionPlan {
  result: ProjectionBuildResult
  inputs: { projectionId: string; input: CountedEmbeddingInput }[]
  coverage: {
    uncovered: { unitId: string; reasonCode: string }[]
    excluded: { unitId: string; reasonCode: string }[]
    nativeFields?: {
      unitId: string
      nativeRef: SourceSpanRef
      field: NativeCellFieldName
      state: 'encoded' | 'uncovered' | 'excluded' | 'unknown'
      reasonCode?: string
    }[]
  }
}

export function lexicalProjectionPlan(
  request: Pick<ProjectionRequest, 'sourceIR' | 'revisionId' | 'recipeId' | 'sourceEpoch' | 'policyEpoch'>
): ProjectionPlan {
  return {
    result: {
      status: 'complete',
      revisionId: request.revisionId,
      rootRef: request.sourceIR.rootRef,
      snapshotHash: request.sourceIR.snapshotHash,
      sourceEpoch: request.sourceEpoch,
      policyEpoch: request.policyEpoch,
      parserProfileId: request.sourceIR.parserProfileId,
      recipeId: request.recipeId,
      embeddingProfileId: null,
      processedSpans: [],
      unprocessedSpans: [],
      data: []
    },
    inputs: [],
    coverage: { uncovered: [], excluded: [] }
  }
}

/** Pure profile packaging, not model/queue/persistence authority. The caller
 * owns the actual count lease and must recheck it across every await. */
export async function buildRetrievalProjections(
  request: ProjectionRequest,
  session: { count: ExactTokenCounter; assertCurrent(): void; maxInputBytes?: number }
): Promise<ProjectionPlan> {
  session.assertCurrent()
  let yieldedAt = performance.now()
  const cooperate = async () => {
    if (performance.now() - yieldedAt < 8) return
    // Alias/navigation work has no model await of its own. Give pending cancel,
    // source-change and socket-close events a turn without weakening any live
    // guard or turning this scheduling budget into a content boundary.
    await new Promise<void>((resolve) => setImmediate(resolve))
    session.assertCurrent()
    yieldedAt = performance.now()
  }
  const layout = createLogicalContentLayout(request.sourceIR, request.semanticUnits, request.revisionId),
    {
      ir,
      units,
      nodes,
      nativeCells,
      disabledCellIds,
      byId,
      bodies,
      owners,
      groups,
      partsFor,
      spans,
      content,
      coordinates,
      nativeCoordinates,
      overlapsDisabled,
      tick
    } = layout,
    profile = EmbeddingProfileSchema.parse(request.profile),
    title = request.title,
    base = {
      revisionId: request.revisionId,
      rootRef: ir.rootRef,
      snapshotHash: ir.snapshotHash,
      sourceEpoch: request.sourceEpoch,
      policyEpoch: request.policyEpoch,
      parserProfileId: ir.parserProfileId,
      recipeId: request.recipeId,
      embeddingProfileId: profile.id
    }
  ProjectionBuildResultSchema.parse({
    ...base,
    status: 'blocked',
    data: null,
    processedSpans: [],
    unprocessedSpans: [],
    reasonCode: 'PROJECTION_PREFLIGHT',
    checkpointRef: null
  })
  const fieldByRef = layout.nativeCellFieldsByRef
  const headingOrder = new Map<string, number>()
  for (const [ordinal, node] of ir.nodes.entries()) {
    if (node.document?.role === 'section_header' || node.document?.role === 'title') headingOrder.set(node.id, ordinal)
  }
  const contexts = (owner: SemanticUnit): { refs: SourceSpanRef[]; fields: NativeCellFields[]; unavailable: boolean } => {
    const refs = new Map<string, SourceSpanRef>(),
      fields = new Map<string, NativeCellFields>(),
      visiting = new Set<string>([owner.unitId]),
      visited = new Set<string>()
    let unavailable = false
    const visit = (unit: SemanticUnit) => {
      for (const edge of unit.relations) {
        tick()
        const reliable =
          (edge.basis === 'parser' && edge.validationState === 'verified') ||
          (edge.basis === 'human' && edge.validationState === 'confirmed')
        if (!isRequiredReadRelation(edge.type) || !reliable) continue
        const key = edge.to.unitId
        if (visiting.has(key)) throw new Error('PROJECTION_REQUIRED_CONTEXT_CYCLE')
        const target = byId.get(key)
        const targets = edge.to.textRange ? [edge.to] : (target?.orderedSpans ?? [edge.to]),
          parts = partsFor(targets),
          native = targets.flatMap((ref) => fieldByRef.get(nativeCellRefKey(ref)) ?? [])
        if (targets.some((ref) => disabledCellIds.has(ref.unitId))) throw new Error('PROJECTION_REQUIRED_CONTEXT_DISABLED')
        if (!parts.length && !native.length) unavailable = true
        for (const item of native) {
          fields.set(nativeCellRefKey(item.nativeRef), item)
          refs.set(nativeCellRefKey(item.nativeRef), item.nativeRef)
        }
        for (const part of parts) {
          if (overlapsDisabled(part)) throw new Error('PROJECTION_REQUIRED_CONTEXT_DISABLED')
          for (const span of spans([part])) refs.set(JSON.stringify(span), span)
        }
        if (visited.has(key)) continue
        if (visiting.size >= 128) throw new Error('PROJECTION_STRUCTURE_RESOURCE_LIMIT')
        visiting.add(key)
        if (target) visit(target)
        visiting.delete(key)
        visited.add(key)
      }
    }
    visit(owner)
    return { refs: [...refs.values()], fields: [...fields.values()], unavailable }
  }
  const divide = (parts: Part[], members: SemanticUnit[]): [Part[], Part[]] | null => {
    if (parts.length > 1) {
      const at = Math.ceil(parts.length / 2)
      return [parts.slice(0, at), parts.slice(at)]
    }
    const part = parts[0],
      size = part.end - part.start
    if (size < 2) return null
    const chars = [...content(parts)],
      middle = Math.floor(size / 2)
    let at = middle,
      nearest = Infinity
    const consider = (i: number) => {
      if (i > 0 && i < size && Math.abs(i - middle) < nearest) {
        at = i
        nearest = Math.abs(i - middle)
      }
    }
    const range = coordinates(part),
      native = nativeCoordinates.get(part.span.unitId)
    for (const member of members)
      if (member.kind !== 'field')
        for (const child of bodies.get(member.unitId)!) {
          tick()
          const position = coordinates(child)
          if (position.key !== range.key) continue
          const point = native ? native.byteToPoint.get(position.end) : position.end
          if (point === undefined) continue
          let boundary = point - part.start
          if (chars[boundary] === '\r') boundary++
          if (chars[boundary] === '\n') boundary++
          consider(boundary)
        }
    if (nearest === Infinity) for (let i = 1; i < size; i++) if (/[。！？.!?\n]/.test(chars[i - 1])) consider(i)
    return [[{ ...part, end: part.start + at }], [{ ...part, start: part.start + at }]]
  }
  const projections: RetrievalProjection[] = [],
    inputs: ProjectionPlan['inputs'] = [],
    processedSpans: SourceSpanRef[] = [],
    unprocessedSpans: SourceSpanRef[] = [],
    coverage: ProjectionPlan['coverage'] = { uncovered: [], excluded: [], nativeFields: [] }
  const fieldCoverage = (unit: SemanticUnit, state: 'uncovered' | 'excluded', reasonCode: string) => {
    for (const item of nativeCells.get(unit.unitId) ?? [])
      coverage.nativeFields!.push(
        ...nativeCellFieldNames.map((field) => ({ unitId: unit.unitId, nativeRef: item.nativeRef, field, state, reasonCode }))
      )
  }
  for (const unit of units) {
    await cooperate()
    session.assertCurrent()
    const body = bodies.get(unit.unitId)!
    if (unit.projectionRole === 'navigation') {
      coverage.excluded.push({ unitId: unit.unitId, reasonCode: 'NAVIGATION_ONLY' })
      fieldCoverage(unit, 'excluded', 'NAVIGATION_ONLY')
      continue
    }
    const unitFields = nativeCells.get(unit.unitId) ?? []
    // Untyped historical/native metadata has no invented encoding proof.
    if (unit.enabled)
      for (const ref of unit.orderedSpans)
        if (nodes.get(ref.unitId)?.cell && !unitFields.some((item) => item.nativeRef.unitId === ref.unitId))
          coverage.nativeFields!.push(
            ...nativeCellFieldNames.map((field) => ({
              unitId: unit.unitId,
              nativeRef: ref,
              field,
              state: 'unknown' as const,
              reasonCode: 'NATIVE_CELL_FIELD_PROOF_UNAVAILABLE'
            }))
          )
    if (!unit.enabled || (!body.length && !unitFields.length)) {
      coverage.excluded.push({ unitId: unit.unitId, reasonCode: unit.enabled ? 'NO_TEXTUAL_REPRESENTATION' : 'UNIT_DISABLED' })
      processedSpans.push(...unit.orderedSpans)
      fieldCoverage(unit, 'excluded', unit.enabled ? 'NO_NATIVE_FIELD_REPRESENTATION' : 'UNIT_DISABLED')
      continue
    }
    if (owners.get(unit.unitId) !== unit.unitId) continue
    const members = groups.get(unit.unitId) ?? [unit],
      memberContexts = members.map(contexts),
      contextParts = partsFor(
        // Relations discover the closest heading first. Serialize the path
        // in source order and keep the order of all other context spans.
        memberContexts
          .flatMap((item) => item.refs)
          .sort((a, b) => (headingOrder.get(a.unitId) ?? ir.nodes.length) - (headingOrder.get(b.unitId) ?? ir.nodes.length)),
        true
      ),
      contextFields = [
        ...new Map(memberContexts.flatMap((item) => item.fields).map((item) => [nativeCellRefKey(item.nativeRef), item])).values()
      ],
      contextRefs = [
        ...new Map(
          [...spans(contextParts), ...contextFields.map((item) => item.nativeRef)].map((ref) => [nativeCellRefKey(ref), ref])
        ).values()
      ],
      { context } = projectionContext(layout, members, contextRefs),
      pending = body.length ? [body] : [],
      prepared: { parts: Part[]; native?: { item: NativeCellFields; fields: NativeCellFieldName[] }; input: CountedEmbeddingInput }[] = []
    let unavailable: string | null = memberContexts.some((item) => item.unavailable)
      ? 'REQUIRED_CONTEXT_UNAVAILABLE'
      : profile.maxInputTokens.state === 'known'
        ? null
        : 'EMBEDDING_CAPACITY_UNKNOWN'
    while (!unavailable && pending.length) {
      session.assertCurrent()
      if (projections.length + prepared.length + pending.length > 100000) throw new Error('PROJECTION_RESOURCE_LIMIT')
      const parts = pending.pop()!,
        text = content(parts),
        serialized = serializeProjectionInput(profile, title, context, contextRefs, text)
      // This is only a tokenizer transport bound. Every accepted projection
      // still requires an exact count of its complete actual serialization.
      const counted = canCountEmbeddingInput(serialized.text, session.maxInputBytes)
        ? await countEmbeddingInput(serialized, session.count)
        : null
      session.assertCurrent()
      if (
        counted?.tokens.state === 'known' &&
        profile.maxInputTokens.state === 'known' &&
        counted.tokens.value <= profile.maxInputTokens.value
      ) {
        prepared.push({ parts, input: counted })
        continue
      }
      if (counted && counted.tokens.state !== 'known') {
        unavailable = 'EMBEDDING_TOKEN_COUNT_UNKNOWN'
        break
      }
      const split = divide(parts, members)
      if (!split) {
        unavailable = context ? 'REQUIRED_CONTEXT_OVERSIZE' : 'EMBEDDING_WRAPPER_OR_ATOM_OVERSIZE'
        break
      }
      pending.push(split[1], split[0])
    }
    if (unavailable) {
      coverage.uncovered.push(...members.map((member) => ({ unitId: member.unitId, reasonCode: unavailable! })))
      unprocessedSpans.push(...unit.orderedSpans)
      members.forEach((member) => fieldCoverage(member, 'uncovered', unavailable!))
      continue
    }
    const nativeFields = [
      ...new Map(
        members.flatMap((member) => nativeCells.get(member.unitId) ?? []).map((item) => [nativeCellRefKey(item.nativeRef), item])
      ).values()
    ]
    for (const item of nativeFields) {
      const pendingFields: NativeCellFieldName[][] = [[...nativeCellFieldNames]]
      while (pendingFields.length) {
        await cooperate()
        session.assertCurrent()
        if (projections.length + prepared.length + pendingFields.length > 100000) throw new Error('PROJECTION_RESOURCE_LIMIT')
        const fields = pendingFields.pop()!,
          serialized = serializeProjectionInput(profile, title, context, contextRefs, '', { item, fields }),
          counted = canCountEmbeddingInput(serialized.text, session.maxInputBytes)
            ? await countEmbeddingInput(serialized, session.count)
            : null
        session.assertCurrent()
        if (
          counted?.tokens.state === 'known' &&
          profile.maxInputTokens.state === 'known' &&
          counted.tokens.value <= profile.maxInputTokens.value
        ) {
          prepared.push({ parts: [], native: { item, fields }, input: counted })
          coverage.nativeFields!.push(
            ...fields.map((field) => ({ unitId: unit.unitId, nativeRef: item.nativeRef, field, state: 'encoded' as const }))
          )
          continue
        }
        if ((!counted || counted.tokens.state === 'known') && fields.length > 1) {
          const at = Math.ceil(fields.length / 2)
          pendingFields.push(fields.slice(at), fields.slice(0, at))
          continue
        }
        const reasonCode = counted && counted.tokens.state !== 'known' ? 'EMBEDDING_TOKEN_COUNT_UNKNOWN' : 'NATIVE_FIELD_ATOM_OVERSIZE'
        coverage.nativeFields!.push(
          ...fields.map((field) => ({ unitId: unit.unitId, nativeRef: item.nativeRef, field, state: 'uncovered' as const, reasonCode }))
        )
        if (!coverage.uncovered.some((entry) => entry.unitId === unit.unitId && entry.reasonCode === reasonCode))
          coverage.uncovered.push({ unitId: unit.unitId, reasonCode })
        unprocessedSpans.push(item.nativeRef)
      }
    }
    coverage.excluded.push(
      ...members.filter((member) => member !== unit).map((member) => ({ unitId: member.unitId, reasonCode: 'REPRESENTED_BY_PARENT' }))
    )
    for (const part of prepared) {
      if (part.input.tokens.state !== 'known') throw new Error('EMBEDDING_TOKEN_COUNT_UNKNOWN')
      const projectionId = uuidv7(),
        projection = RetrievalProjectionSchema.parse({
          projectionId,
          semanticUnitId: unit.unitId,
          revisionId: base.revisionId,
          orderedSourceSpans: part.native ? [part.native.item.nativeRef] : spans(part.parts),
          contextRefs,
          ...(part.native || contextFields.length
            ? {
                encodedNativeFields: [
                  ...(part.native ? [encodedNativeCellField(part.native.item, part.native.fields)] : []),
                  ...contextFields.map((item) => encodedNativeCellField(item))
                ]
              }
            : {}),
          ...(part.native ? { nativeFieldContent: encodedNativeCellField(part.native.item, part.native.fields) } : {}),
          supportGroup: {
            id: unit.unitId,
            semanticUnitIds: [unit.unitId, ...members.filter((member) => member !== unit).map((member) => member.unitId)]
          },
          profileId: profile.id,
          serializationVersion:
            profile.serializationVersion + (part.native || contextFields.length ? '/native-cell-fields-v1' : '/structural-projection-v1'),
          actualInputHash: part.input.actualInputHash,
          tokenMeasurement: {
            state: 'exact',
            tokens: part.input.tokens.value,
            tokenizerId: profile.tokenizer.id,
            version: profile.tokenizer.version
          },
          coverageState: 'complete',
          indexState: 'pending'
        })
      projections.push(projection)
      inputs.push({ projectionId, input: part.input })
      processedSpans.push(...projection.orderedSourceSpans)
    }
  }
  session.assertCurrent()
  const result = ProjectionBuildResultSchema.parse(
    coverage.uncovered.length
      ? { ...base, status: 'partial', data: projections, processedSpans, unprocessedSpans, reasonCode: 'VECTOR_UNCOVERED' }
      : { ...base, status: 'complete', data: projections, processedSpans, unprocessedSpans }
  )
  await cooperate()
  session.assertCurrent()
  return { result, inputs, coverage }
}
