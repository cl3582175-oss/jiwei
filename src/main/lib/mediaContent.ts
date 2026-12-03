import type { CoverageInventory, SemanticUnit, SourceIR } from '../../shared/ragCore'

const capabilityIssue = /^(?:AUDIO|TRANSCRIPT|FRAME_ANALYSIS)_(?:UNAVAILABLE|UNKNOWN)$/
const observationWarnings = new Set([
  'UTTERANCE_BOUNDARIES_NOT_SEMANTICALLY_VERIFIED',
  'ASR_TRANSCRIPT_ACCURACY_UNVERIFIED',
  'SPEAKER_UNAVAILABLE',
  'SCENE_UNAVAILABLE',
  'MODEL_SPEAKER_UNVERIFIED',
  'MODEL_SCENE_UNVERIFIED'
])
const bodyBasis =
  'media structure/capabilities are metadata; transcript availability does not attest ASR accuracy or original semantic completeness'

/** Derive a body view without rewriting a retained artifact, IR or unit. Legacy
 * role inference needs the old producer's typed structure and capability issue;
 * an empty persisted string, by itself, is never evidence of metadata. */
export function mediaContentView(ir: SourceIR, units: readonly SemanticUnit[]) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    codes = new Map<string, Set<string>>()
  for (const issue of ir.issues)
    for (const span of issue.spans) {
      const values = codes.get(span.unitId) ?? new Set<string>()
      values.add(issue.code)
      codes.set(span.unitId, values)
    }
  const ownNode = (unit: SemanticUnit) => {
    if (unit.basis !== 'structure' || unit.nativeRefs.length !== 1 || unit.orderedSpans.length !== 1) return undefined
    const ref = unit.nativeRefs[0],
      ordered = unit.orderedSpans[0],
      node = nodes.get(ref.unitId)
    return node &&
      unit.unitId === node.id &&
      ordered.unitId === node.id &&
      !ref.textRange &&
      !ordered.textRange &&
      ref.view !== 'corrected' &&
      ordered.view !== 'corrected' &&
      node.kind === 'media' &&
      node.text === null &&
      !node.cell &&
      !node.field &&
      !node.document
      ? node
      : undefined
  }
  const roots = new Set(
    units.flatMap((unit) => {
      if (unit.kind !== 'section' || (unit.projectionRole !== undefined && unit.projectionRole !== 'navigation')) return []
      const node = ownNode(unit),
        location = node?.nativeRefs[0]?.location
      return node?.parentId === null &&
        location?.kind === 'source' &&
        location.precision === 'source' &&
        location.validationStatus === 'verified' &&
        (unit.projectionRole === 'navigation' || [...(codes.get(node.id) ?? [])].some((code) => capabilityIssue.test(code)))
        ? [node.id]
        : []
    })
  )
  const metadataUnitIds = new Set<string>(),
    metadataNodes = new Set<string>(),
    unavailableNodes = new Set(ir.contentInventory.unavailable.spans.map((span) => span.unitId)),
    unavailableTextUnitIds = new Set<string>()
  for (const unit of units) {
    const node = ownNode(unit),
      location = node?.nativeRefs[0]?.location,
      ability = location?.kind === 'native' ? /^ability:(audio|transcript|frames)$/.exec(location.recordId)?.[1] : undefined,
      prefix = ability === 'frames' ? 'FRAME_ANALYSIS' : ability?.toUpperCase(),
      capability =
        unit.kind === 'native_block' &&
        node?.parentId !== null &&
        !!node?.parentId &&
        roots.has(node.parentId) &&
        location?.kind === 'native' &&
        location.precision === 'unknown' &&
        location.validationStatus === 'unverified' &&
        !!prefix &&
        ['UNAVAILABLE', 'UNKNOWN'].some(
          (state) => codes.get(node.id)?.has(prefix + '_' + state) && codes.get(node.parentId!)?.has(prefix + '_' + state)
        ),
      provenMetadata = !!node && (roots.has(node.id) || capability)
    if (unit.projectionRole === 'navigation' || (unit.projectionRole === undefined && provenMetadata)) {
      metadataUnitIds.add(unit.unitId)
      if (provenMetadata) metadataNodes.add(node!.id)
    } else if (
      unit.orderedSpans.length &&
      unit.orderedSpans.every(
        (span) => span.view !== 'corrected' && nodes.get(span.unitId)?.text === null && unavailableNodes.has(span.unitId)
      )
    )
      unavailableTextUnitIds.add(unit.unitId)
  }
  const uncertainContent = new Set(
      ir.issues.filter((issue) => !observationWarnings.has(issue.code)).flatMap((issue) => issue.spans.map((span) => span.unitId))
    ),
    original = ir.contentInventory,
    inventory: CoverageInventory = {
      ...original,
      represented: { ...original.represented, spans: original.represented.spans.filter((span) => !metadataNodes.has(span.unitId)) },
      unknown: {
        ...original.unknown,
        spans: original.unknown.spans.filter(
          (span) => !roots.has(span.unitId) && !unavailableNodes.has(span.unitId) && uncertainContent.has(span.unitId)
        )
      },
      basis: original.basis.includes(bodyBasis) ? original.basis : original.basis + '; ' + bodyBasis
    }
  return { metadataUnitIds, unavailableTextUnitIds, inventory }
}
