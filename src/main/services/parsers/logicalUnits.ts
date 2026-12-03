import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import {
  DomainIdSchema,
  ManualBoundaryConstraintSchema,
  SemanticUnitSchema,
  ProseBoundaryPolicySchema,
  sameSource,
  type ProseBoundaryPolicy,
  type ProseBoundaryDecision,
  type EmbeddingProfile,
  type ProseSourceFamily,
  type LogicalBoundaryEvidence,
  type ManualBoundaryConstraint,
  type SemanticUnit,
  type SourceIR,
  type SourceSpanRef
} from '../../../shared/ragCore'
import { createLogicalContentLayout, type LogicalPart } from '../../lib/logicalContent'
import { scoreProseBoundaries, compareProseSentenceGroups, type ProseCandidate, type ProseModelSession } from './prose'

export interface LogicalUnitRequest {
  sourceIR: SourceIR
  semanticUnits: readonly SemanticUnit[]
  recipeId: string
  revisionId: string
  constraints: readonly ManualBoundaryConstraint[]
}
export type LogicalUnitPlan =
  | { status: 'ready'; units: SemanticUnit[]; semanticState: 'unavailable' | 'suggested' | 'partial' | 'not_applicable' }
  | { status: 'conflict'; units: null; conflicts: { constraintIds: string[]; reasonCode: string }[] }

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const hardKinds = new Set(['table', 'row', 'cell', 'image', 'code', 'field', 'media', 'slide', 'message'])
const hardRoles = new Set(['list_item', 'list_container', 'section_header', 'title', 'table_header', 'caption', 'footnote'])
type Interval = { start: number; end: number }

/** Source-native logical boundary planning. This consumes normalized draft
 * intent, not renderer patches or permission grants. The durable draft/rebase
 * owner must authorize/load it; physical model capacity never rewrites it. */
function prepareLogicalBoundaries(input: LogicalUnitRequest, session: { assertCurrent(): void }) {
  session.assertCurrent()
  DomainIdSchema.parse(input.recipeId)
  DomainIdSchema.parse(input.revisionId)
  if (input.constraints.length > 200) throw new Error('MANUAL_CONSTRAINT_RESOURCE_LIMIT')
  const layout = createLogicalContentLayout(input.sourceIR, input.semanticUnits, input.revisionId),
    { ir, units, bodies, owners, groups, textMap, coordinates, nativeCoordinates, tick } = layout
  type Owner = Interval & { unit: SemanticUnit; members: SemanticUnit[]; parts: LogicalPart[] }
  type FlatPart = Interval & { part: LogicalPart; position: ReturnType<typeof coordinates>; owner: Owner }
  const contentOwners: Owner[] = [],
    flat: FlatPart[] = [],
    byCoordinate = new Map<string, FlatPart[]>()
  let length = 0
  for (const unit of units) {
    const parts = bodies.get(unit.unitId)!
    if (owners.get(unit.unitId) !== unit.unitId || unit.projectionRole === 'navigation' || !parts.length) continue
    const owner: Owner = {
      unit,
      members: groups.get(unit.unitId) ?? [unit],
      parts,
      start: length,
      end: length + parts.reduce((sum, part) => sum + part.end - part.start, 0)
    }
    contentOwners.push(owner)
    for (const part of parts) {
      const position = coordinates(part),
        entry = { part, position, owner, start: length, end: length + part.end - part.start }
      flat.push(entry)
      const entries = byCoordinate.get(position.key) ?? []
      entries.push(entry)
      byCoordinate.set(position.key, entries)
      length = entry.end
    }
  }
  for (const entries of byCoordinate.values()) entries.sort((a, b) => a.position.start - b.position.start)
  const prefixEnds = new Map(
    [...byCoordinate].map(([key, entries]) => {
      let end = 0
      return [key, entries.map((entry) => (end = Math.max(end, entry.position.end)))]
    })
  )
  const firstAfter = (size: number, endAt: (index: number) => number, at: number) => {
    let low = 0,
      high = size
    while (low < high) {
      const middle = (low + high) >>> 1
      if (endAt(middle) <= at) low = middle + 1
      else high = middle
    }
    return low
  }
  const ownersWithin = (start: number, end: number) => {
    const selected: Owner[] = []
    for (
      let i = firstAfter(contentOwners.length, (index) => contentOwners[index].end, start);
      i < contentOwners.length && contentOwners[i].start < end;
      i++
    ) {
      tick()
      selected.push(contentOwners[i])
    }
    return selected
  }
  const hardAncestry = new Map<string, boolean>()
  const withinHardStructure = (unitId: string): boolean => {
    const cached = hardAncestry.get(unitId)
    if (cached !== undefined) return cached
    const path: string[] = []
    let node = layout.nodes.get(unitId),
      hard = false
    while (node) {
      tick()
      path.push(node.id)
      if (hardKinds.has(node.kind) || hardRoles.has(node.document?.role ?? '')) {
        hard = true
        break
      }
      const known = hardAncestry.get(node.id)
      if (known !== undefined) {
        hard = known
        break
      }
      node = node.parentId === null ? undefined : layout.nodes.get(node.parentId)
    }
    for (const id of path) hardAncestry.set(id, hard)
    return hard
  }
  const prose = (owner: Owner) => {
    if (!['native', 'document', 'text', 'image', 'message'].includes(ir.formatFamily) || owner.unit.kind !== 'paragraph') return false
    return !owner.parts.some((part) => withinHardStructure(part.span.unitId))
  }
  const resolve = (span: SourceSpanRef): Interval => {
    tick()
    if (
      !span.textRange ||
      span.revisionId !== input.revisionId ||
      span.sourceSnapshotHash !== ir.snapshotHash ||
      !sameSource(span.rootRef, ir.rootRef) ||
      span.location.validationStatus !== 'verified' ||
      span.location.precision === 'unknown'
    )
      throw new Error('MANUAL_ANCHOR_IDENTITY_MISMATCH')
    const target = textMap.resolve(span),
      part = layout.partsFor([span])[0]
    if (!part) throw new Error('MANUAL_ANCHOR_UNRESOLVED')
    const position = coordinates(part),
      candidates = byCoordinate.get(position.key) ?? [],
      segments: Interval[] = []
    let covered = position.start,
      original = ''
    // Searching by native coordinates preserves repeated text occurrences and
    // also resolves verified CST aliases to the actual enclosing source bytes.
    const prefix = prefixEnds.get(position.key) ?? []
    for (let index = firstAfter(prefix.length, (i) => prefix[i], position.start); index < candidates.length; index++) {
      const entry = candidates[index]
      tick()
      if (entry.position.end <= position.start) continue
      if (entry.position.start >= position.end) break
      const from = Math.max(position.start, entry.position.start),
        to = Math.min(position.end, entry.position.end)
      if (from !== covered) throw new Error('MANUAL_ANCHOR_AMBIGUOUS_OR_UNRESOLVED')
      if (!entry.owner.unit.enabled) throw new Error('MANUAL_ANCHOR_DISABLED')
      const native = nativeCoordinates.get(entry.part.span.unitId),
        left = native ? native.byteToPoint.get(from) : from,
        right = native ? native.byteToPoint.get(to) : to
      if (left === undefined || right === undefined) throw new Error('MANUAL_ANCHOR_UNRESOLVED')
      const start = entry.start + left - entry.part.start,
        end = entry.start + right - entry.part.start
      if (segments.length && segments.at(-1)!.end !== start) throw new Error('MANUAL_ANCHOR_NONCONTIGUOUS')
      segments.push({ start, end })
      original += textMap.slice(entry.part.span.unitId, left, right).text
      covered = to
    }
    if (covered !== position.end || !segments.length || original !== target.text) throw new Error('MANUAL_ANCHOR_UNRESOLVED')
    return { start: segments[0].start, end: segments.at(-1)!.end }
  }
  const contained = (value: Interval, anchors: Interval[]) => {
    let at = value.start
    for (const anchor of anchors) {
      if (anchor.end <= at) continue
      if (anchor.start > at) return false
      at = Math.max(at, anchor.end)
      if (at >= value.end) return true
    }
    return false
  }
  const nativeExtent = new Map(
      contentOwners.map((owner) => {
        let start = Infinity,
          end = -Infinity
        for (const member of owner.members)
          for (const span of [...member.nativeRefs, ...member.orderedSpans]) {
            tick()
            const order = layout.nodes.get(span.unitId)!.order
            start = Math.min(start, order)
            end = Math.max(end, order)
          }
        return [owner, { start, end }]
      })
    ),
    unresolvedNodes = new Set([
      ...ir.contentInventory.unavailable.spans.map((span) => span.unitId),
      ...ir.contentInventory.unknown.spans.map((span) => span.unitId),
      // Coverage may address complete original ranges rather than extraction
      // leaves. Native warnings still retain their own adjacency barriers.
      ...ir.issues.filter((issue) => issue.severity !== 'info').flatMap((issue) => issue.spans.map((span) => span.unitId)),
      ...units
        .filter((unit) => !unit.enabled && unit.projectionRole !== 'navigation' && !bodies.get(unit.unitId)!.length)
        .flatMap((unit) => unit.nativeRefs.map((span) => span.unitId))
    ]),
    hardOrders = ir.nodes
      .filter((node) => hardKinds.has(node.kind) || hardRoles.has(node.document?.role ?? '') || unresolvedNodes.has(node.id))
      .map((node) => node.order)
      .sort((a, b) => a - b)
  const opaqueOrders = ir.nodes
      .filter((node) => hardRoles.has(node.document?.role ?? '') || unresolvedNodes.has(node.id))
      .map((node) => node.order)
      .sort((a, b) => a - b),
    subtreeEnds = new Map(ir.nodes.map((node) => [node.id, node.order])),
    childCounts = new Map<string, number>()
  for (const node of ir.nodes) if (node.parentId) childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1)
  const leaves = ir.nodes.filter((node) => !childCounts.has(node.id)).map((node) => node.id)
  while (leaves.length) {
    tick()
    const id = leaves.pop()!,
      parent = layout.nodes.get(id)!.parentId
    if (parent) {
      subtreeEnds.set(parent, Math.max(subtreeEnds.get(parent)!, subtreeEnds.get(id)!))
      const remaining = childCounts.get(parent)! - 1
      childCounts.set(parent, remaining)
      if (!remaining) leaves.push(parent)
    }
  }
  const crossesOpaqueGap = (extent: Interval) => {
    let previous: FlatPart | undefined
    for (let i = firstAfter(flat.length, (index) => flat[index].end, extent.start); i < flat.length && flat[i].start < extent.end; i++) {
      tick()
      const current = flat[i]
      if (previous) {
        const from = subtreeEnds.get(previous.part.span.unitId)!,
          to = layout.nodes.get(current.part.span.unitId)!.order,
          next = opaqueOrders[firstAfter(opaqueOrders.length, (index) => opaqueOrders[index], from)]
        if (next !== undefined && from < next && next < to) return true
      }
      previous = current
    }
    return false
  }
  const structuralParent = (unit: SemanticUnit) => {
    let current = unit
    while (!layout.nodes.has(current.unitId) && current.boundaryEvidence && current.parent) {
      tick()
      const parent = layout.byId.get(current.parent)
      if (!parent || parent.projectionRole !== 'navigation' || parent.kind !== current.kind) break
      // Synthetic split ancestry records lineage. Retired native containers
      // still retain the actual structural parent used for compatibility.
      current = parent
    }
    return current.parent
  }
  const compatible = (left: Owner, right: Owner) => {
    if (
      !left.unit.enabled ||
      !right.unit.enabled ||
      structuralParent(left.unit) !== structuralParent(right.unit) ||
      !(left.unit.kind === right.unit.kind || (prose(left) && prose(right)))
    )
      return false
    const from = nativeExtent.get(left)!.end,
      to = nativeExtent.get(right)!.start,
      nextHard = hardOrders[firstAfter(hardOrders.length, (index) => hardOrders[index], from)]
    // Textual adjacency cannot erase an unread image or another non-textual
    // format object that is still present between the original source units.
    return nextHard === undefined || nextHard >= to
  }
  const permittedSplit = (at: number) => {
    const candidate = contentOwners[firstAfter(contentOwners.length, (index) => contentOwners[index].end, at)],
      owner = candidate?.start < at && at < candidate.end ? candidate : undefined
    if (!owner) return at > 0 && at < length
    if (prose(owner)) return true
    // An explicit human split in a native Cornell body is allowed. Automatic
    // prose refinement must never dissolve the enclosing row. Other formats
    // retain their own indivisible record/field/utterance boundaries.
    if (ir.formatFamily === 'native' && owner.unit.kind === 'record')
      return flat.some((entry) => {
        if (entry.owner !== owner || at < entry.start || at > entry.end || withinHardStructure(entry.part.span.unitId)) return false
        let node = layout.nodes.get(entry.part.span.unitId)
        while (node) {
          tick()
          if (node.kind === 'paragraph' || node.document?.role === 'paragraph') return true
          node = node.parentId === null ? undefined : layout.nodes.get(node.parentId)
        }
        return false
      })
    return false
  }
  type Validated = { constraint: ManualBoundaryConstraint; extent: Interval; at?: number }
  const validated: Validated[] = [],
    conflicts: Extract<LogicalUnitPlan, { status: 'conflict' }>['conflicts'] = [],
    ids = new Set<string>()
  for (const raw of input.constraints) {
    session.assertCurrent()
    const parsed = ManualBoundaryConstraintSchema.safeParse(raw)
    if (!parsed.success) {
      conflicts.push({ constraintIds: DomainIdSchema.safeParse(raw.id).success ? [raw.id] : [], reasonCode: 'MANUAL_CONSTRAINT_INVALID' })
      continue
    }
    const constraint = parsed.data
    try {
      if (ids.has(constraint.id)) throw new Error('MANUAL_CONSTRAINT_DUPLICATE')
      ids.add(constraint.id)
      if (constraint.baseRevisionId !== input.revisionId) throw new Error('MANUAL_REVISION_MISMATCH')
      const anchors = constraint.anchors.map(resolve)
      for (let i = 1; i < anchors.length; i++) if (anchors[i - 1].end > anchors[i].start) throw new Error('MANUAL_ANCHOR_ORDER_OR_OVERLAP')
      if (sha(constraint.anchors.map((span) => textMap.resolve(span).text).join('')) !== constraint.beforeHash)
        throw new Error('MANUAL_BEFORE_HASH_MISMATCH')
      if (constraint.intent.type === 'must_link') {
        const spans = constraint.intent.spans.map(resolve)
        if (spans.some((range) => !contained(range, anchors))) throw new Error('MANUAL_INTENT_OUTSIDE_ANCHORS')
        for (let i = 1; i < spans.length; i++) if (spans[i - 1].end !== spans[i].start) throw new Error('MANUAL_LINK_NONADJACENT')
        const extent = { start: spans[0].start, end: spans.at(-1)!.end },
          affected = ownersWithin(extent.start, extent.end)
        if (crossesOpaqueGap(extent)) throw new Error('MANUAL_LINK_HARD_STRUCTURE')
        for (let i = 1; i < affected.length; i++)
          if (!compatible(affected[i - 1], affected[i])) throw new Error('MANUAL_LINK_HARD_STRUCTURE')
        validated.push({ constraint, extent })
      } else {
        const left = resolve(constraint.intent.left),
          right = resolve(constraint.intent.right)
        if (!contained(left, anchors) || !contained(right, anchors)) throw new Error('MANUAL_INTENT_OUTSIDE_ANCHORS')
        if (left.end !== right.start) throw new Error('MANUAL_SPLIT_NONADJACENT')
        if (!permittedSplit(left.end)) throw new Error('MANUAL_SPLIT_HARD_STRUCTURE')
        validated.push({ constraint, extent: { start: left.start, end: right.end }, at: left.end })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message === 'PROJECTION_STRUCTURE_RESOURCE_LIMIT') throw error
      conflicts.push({
        constraintIds: [constraint.id],
        reasonCode: /^MANUAL_[A-Z_]+$/.test(message) ? message : 'MANUAL_ANCHOR_UNRESOLVED'
      })
    }
  }
  const links = validated.filter((entry) => entry.at === undefined),
    splits = validated.filter((entry) => entry.at !== undefined)
  for (const split of splits)
    for (const link of links)
      if (link.extent.start < split.at! && split.at! < link.extent.end)
        conflicts.push({ constraintIds: [split.constraint.id, link.constraint.id].sort(), reasonCode: 'MANUAL_BOUNDARY_CONTRADICTION' })
  if (conflicts.length) return { status: 'conflict' as const, units: null, conflicts }
  return {
    status: 'ready' as const,
    layout,
    ir,
    units,
    tick,
    contentOwners,
    flat,
    length,
    firstAfter,
    ownersWithin,
    prose,
    structuralParent,
    crossesOpaqueGap,
    compatible,
    validated,
    links,
    splits
  }
}

/** Same synchronous source/hard-boundary validation used by the logical planner.
 * No model execution or authority is granted by this pure validation. */
export function validateManualBoundaryIntent(input: LogicalUnitRequest): Extract<LogicalUnitPlan, { status: 'conflict' }>['conflicts'] {
  const prepared = prepareLogicalBoundaries(input, { assertCurrent() {} })
  return prepared.status === 'conflict' ? prepared.conflicts : []
}

export async function deriveLogicalUnits(
  input: LogicalUnitRequest,
  session: {
    assertCurrent(): void
    proseUnavailableReason?: string
    prose?: {
      policy: ProseBoundaryPolicy
      profile: EmbeddingProfile
      profileHash: string
      sourceFamily: ProseSourceFamily
      model: ProseModelSession
    }
  }
): Promise<LogicalUnitPlan> {
  const prepared = prepareLogicalBoundaries(input, session)
  if (prepared.status === 'conflict') return { status: 'conflict', units: null, conflicts: prepared.conflicts }
  const {
    layout,
    units,
    tick,
    contentOwners,
    flat,
    length,
    firstAfter,
    ownersWithin,
    prose,
    structuralParent,
    crossesOpaqueGap,
    compatible,
    validated,
    links,
    splits
  } = prepared
  type Owner = (typeof contentOwners)[number]
  session.assertCurrent()
  const breaks = new Set(contentOwners.slice(0, -1).map((owner) => owner.end))
  for (const link of links) for (const at of breaks) if (link.extent.start < at && at < link.extent.end) breaks.delete(at)
  for (const split of splits) breaks.add(split.at!)
  type Comparison = { at: number; evidence: ProseBoundaryDecision }
  type Assessment = { decisions: Comparison[]; reason: string | null }
  const assessments = new Map<Owner, Assessment>(),
    semanticSplits = new Set<number>(),
    semanticMerges = new Set<number>(),
    partsWithin = (start: number, end: number) => {
      const parts: LogicalPart[] = []
      for (let index = firstAfter(flat.length, (i) => flat[i].end, start); index < flat.length && flat[index].start < end; index++) {
        const entry = flat[index]
        tick()
        parts.push({
          ...entry.part,
          start: entry.part.start + Math.max(start - entry.start, 0),
          end: entry.part.end - Math.max(entry.end - end, 0)
        })
      }
      return parts
    }
  for (const owner of contentOwners)
    if (owner.unit.enabled && prose(owner))
      assessments.set(owner, {
        decisions: [],
        reason: session.prose ? null : (session.proseUnavailableReason ?? 'PROSE_POLICY_UNCONFIGURED')
      })
  const checkedPolicy = session.prose ? ProseBoundaryPolicySchema.safeParse(session.prose.policy) : null,
    policy = checkedPolicy?.success ? checkedPolicy.data : null,
    capability = session.prose,
    policyRef = policy
      ? {
          policyHash: sha(JSON.stringify(policy)),
          sourceFamily: policy.sourceFamily,
          profileId: policy.profileId,
          profileHash: policy.profileHash,
          datasetVersionId: policy.calibration.datasetVersionId,
          collectionHash: policy.calibration.collectionHash,
          labelManifestHash: policy.calibration.labelManifestHash,
          segmentationHash: sha(JSON.stringify(policy.segmentation))
        }
      : undefined
  const manualAt = (at: number) =>
    validated
      .filter((entry) => (entry.at === undefined ? entry.extent.start < at && at < entry.extent.end : entry.at === at))
      .map((entry) => entry.constraint.id)
  const decision = (
    left: ProseBoundaryDecision['left'],
    right: ProseBoundaryDecision['right'],
    at: number,
    similarity: number,
    proposal: ProseBoundaryDecision['proposal'],
    edge: boolean
  ): Comparison => {
    const refs = manualAt(at)
    let action: ProseBoundaryDecision['action'] = 'keep'
    if (refs.length && proposal !== 'uncertain') action = 'manual_locked'
    else if (!edge && proposal === 'split') {
      if (!breaks.has(at)) {
        breaks.add(at)
        semanticSplits.add(at)
      }
      action = 'split'
    } else if (edge && proposal === 'continue' && breaks.delete(at)) {
      semanticMerges.add(at)
      action = 'merge'
    }
    return { at, evidence: { left, right, similarity, proposal, action, manualConstraintRefs: refs } }
  }
  if (capability && !policy) for (const assessment of assessments.values()) assessment.reason = 'PROSE_POLICY_INVALID'
  if (capability && policy) {
    const check = () => {
        session.assertCurrent()
        capability.model.assertCurrent()
      },
      model: ProseModelSession = {
        assertCurrent: check,
        count: (text) => capability.model.count(text),
        embed: (texts) => capability.model.embed(texts)
      },
      inputFor = (owner: Owner) => ({
        profile: capability.profile,
        profileHash: capability.profileHash,
        policy,
        sourceFamily: capability.sourceFamily,
        text: layout.canonicalContent(owner.parts)
      }),
      window = (owner: Owner, value: ProseCandidate['left']) => ({
        spans: layout.spans(partsWithin(owner.start + value.start, owner.start + value.end)),
        actualInputHash: value.actualInputHash,
        tokens: value.tokens
      })
    for (const [owner, assessment] of assessments) {
      check()
      if (crossesOpaqueGap(owner)) {
        assessment.reason = 'PROSE_STRUCTURE_GAP'
        continue
      }
      const result = await scoreProseBoundaries(inputFor(owner), model)
      check()
      if (result.state === 'unavailable') {
        assessment.reason = result.reasonCode
        continue
      }
      if (result.state === 'suggested')
        for (const candidate of result.candidates)
          assessment.decisions.push(
            decision(
              window(owner, candidate.left),
              window(owner, candidate.right),
              owner.start + candidate.at,
              candidate.similarity,
              candidate.decision,
              false
            )
          )
    }
    if (policy.criterion.merge === 'compatible_siblings')
      for (let i = 1; i < contentOwners.length; i++) {
        const left = contentOwners[i - 1],
          right = contentOwners[i],
          a = assessments.get(left),
          b = assessments.get(right)
        if (!a || !b || a.reason || b.reason || !compatible(left, right) || crossesOpaqueGap({ start: left.start, end: right.end }))
          continue
        const views = (owner: Owner) => [...new Set(owner.parts.map((part) => part.span.view))].sort().join(',')
        if (views(left) !== views(right)) continue
        check()
        const result = await compareProseSentenceGroups(
          {
            left: layout.canonicalContent(left.parts),
            right: layout.canonicalContent(right.parts),
            segmentation: policy.segmentation,
            groupSentences: policy.groupSentences,
            profile: capability.profile,
            profileHash: capability.profileHash
          },
          model
        )
        check()
        if (result.state !== 'compared') {
          a.reason = b.reason = result.reasonCode
          continue
        }
        const proposal =
            result.similarity <= policy.criterion.splitAtMost
              ? 'split'
              : result.similarity >= policy.criterion.continueAtLeast
                ? 'continue'
                : 'uncertain',
          comparison = decision(window(left, result.left), window(right, result.right), left.end, result.similarity, proposal, true)
        a.decisions.push(comparison)
        b.decisions.push(comparison)
      }
  }
  // Build one position index. A split paragraph must not rescan all of its
  // decisions for every resulting fragment. Cross-owner comparisons belong to
  // both owners but remain one evidence occurrence.
  const decisionOwners = new Map<Comparison, Set<Owner>>()
  for (const [owner, assessment] of assessments)
    for (const comparison of assessment.decisions) {
      tick()
      const owners = decisionOwners.get(comparison) ?? new Set<Owner>()
      owners.add(owner)
      decisionOwners.set(comparison, owners)
    }
  const decisionsByPosition = [...decisionOwners.keys()].sort((a, b) => a.at - b.at)
  const semanticFor = (affected: Owner[], start: number, end: number): LogicalBoundaryEvidence['semantic'] => {
    const records = affected.map((owner) => assessments.get(owner)).filter((value): value is Assessment => !!value),
      affectedSet = new Set(affected),
      compared: Comparison[] = [],
      reason = records.find((record) => record.reason)?.reason,
      uncertainSpans = reason ? layout.spans(partsWithin(start, end)) : []
    for (
      let i = firstAfter(decisionsByPosition.length, (index) => decisionsByPosition[index].at, start - 1);
      i < decisionsByPosition.length && decisionsByPosition[i].at <= end;
      i++
    ) {
      tick()
      const comparison = decisionsByPosition[i]
      if ([...decisionOwners.get(comparison)!].some((owner) => affectedSet.has(owner))) compared.push(comparison)
    }
    if (compared.length && policyRef)
      return reason
        ? { state: 'partial', policyRef, decisions: compared.map((row) => row.evidence), reasonCode: reason, uncertainSpans }
        : { state: 'suggested', policyRef, decisions: compared.map((row) => row.evidence) }
    if (reason) return { state: 'unavailable', reasonCode: reason, ...(policyRef ? { policyRef } : {}), uncertainSpans }
    return { state: 'not_applicable' }
  }
  const mergePoints = [...semanticMerges].sort((a, b) => a - b),
    semanticOrigin = (start: number, end: number) => {
      const next = mergePoints[firstAfter(mergePoints.length, (i) => mergePoints[i], start)]
      return semanticSplits.has(start) || semanticSplits.has(end) || (next !== undefined && next < end)
    }
  const points = [0, ...[...breaks].sort((a, b) => a - b), length],
    replacements: SemanticUnit[] = [],
    insertions = new Map<string, SemanticUnit[]>(),
    retired = new Set<string>(),
    changed = new Map<string, SemanticUnit>()
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1],
      end = points[i]
    if (end <= start) continue
    const affected = ownersWithin(start, end),
      first = affected[0],
      constraintRefs = validated
        .filter((entry) =>
          entry.at !== undefined ? start <= entry.at && entry.at <= end : entry.extent.start < end && start < entry.extent.end
        )
        .map((entry) => entry.constraint.id),
      manualConstraintRefs = [
        ...new Set([...affected.flatMap((owner) => owner.members.flatMap((member) => member.manualConstraintRefs)), ...constraintRefs])
      ],
      evidence = {
        version: 'logical-boundaries-v1' as const,
        recipeId: input.recipeId,
        sourceUnitIds:
          affected.length === 1 && start === first.start && end === first.end && first.unit.boundaryEvidence
            ? first.unit.boundaryEvidence.sourceUnitIds
            : affected.map((owner) => owner.unit.unitId),
        semantic: semanticFor(affected, start, end)
      }
    if (affected.length === 1 && start === first.start && end === first.end) {
      if (constraintRefs.length || (first.unit.enabled && prose(first)))
        changed.set(first.unit.unitId, SemanticUnitSchema.parse({ ...first.unit, manualConstraintRefs, boundaryEvidence: evidence }))
      continue
    }
    const parts = partsWithin(start, end)
    for (const owner of affected) for (const member of owner.members) retired.add(member.unitId)
    const unique = <T>(values: T[]) => [...new Map(values.map((value) => [JSON.stringify(value), value])).values()]
    const replacement = SemanticUnitSchema.parse({
      unitId: uuidv7(),
      revisionId: input.revisionId,
      kind: first.unit.kind,
      nativeRefs: unique(affected.flatMap((owner) => owner.unit.nativeRefs)),
      orderedSpans: layout.spans(parts),
      parent: affected.length === 1 ? first.unit.unitId : structuralParent(first.unit),
      children: [],
      relations: unique(affected.flatMap((owner) => owner.members.flatMap((member) => member.relations))),
      ...(affected.some((owner) => owner.members.some((member) => member.auxiliary?.length))
        ? { auxiliary: unique(affected.flatMap((owner) => owner.members.flatMap((member) => member.auxiliary ?? []))) }
        : {}),
      basis: semanticOrigin(start, end) ? 'semantic' : 'human',
      manualConstraintRefs,
      boundaryEvidence: evidence,
      projectionRole: 'content',
      enabled: true
    })
    replacements.push(replacement)
    const insertion = insertions.get(first.unit.unitId) ?? []
    insertion.push(replacement)
    insertions.set(first.unit.unitId, insertion)
  }
  const output = units.flatMap((unit) => [
    retired.has(unit.unitId) ? SemanticUnitSchema.parse({ ...unit, projectionRole: 'navigation' }) : (changed.get(unit.unitId) ?? unit),
    ...(insertions.get(unit.unitId) ?? [])
  ])
  const byId = new Map(output.map((unit) => [unit.unitId, unit]))
  for (const replacement of replacements) {
    if (replacement.parent) {
      const parent = byId.get(replacement.parent)
      if (parent) parent.children.push(replacement.unitId)
    }
  }
  session.assertCurrent()
  return {
    status: 'ready',
    units: output.map((unit) => SemanticUnitSchema.parse(unit)),
    semanticState: [...assessments.values()].some((value) => value.decisions.length)
      ? [...assessments.values()].some((value) => value.reason)
        ? 'partial'
        : 'suggested'
      : [...assessments.values()].some((value) => value.reason)
        ? 'unavailable'
        : 'not_applicable'
  }
}
