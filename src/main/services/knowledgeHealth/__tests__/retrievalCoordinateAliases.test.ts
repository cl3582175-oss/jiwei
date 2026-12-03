import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import type { GoldAtom, OriginalAnchor, SemanticUnit, SourceIR, SourceLocation, SourceSpanRef } from '@shared/ragCore'
import { matchGoldEvidence } from '@shared/ragEvidenceGold'
import { originalRetrievalAnchor } from '@shared/ragRetrievalEvaluation'
import { documentTextArtifact } from '../../parsers/documentText'
import { documentSourceIR } from '../../parsers/sourceIR'
import { deriveDocumentUnits } from '../../parsers/documentUnits'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { payloadHash } from '../../../db/derivedPayloads'
import { createRetrievalCoordinateAliases, retrievalAnchorsForGold } from '../retrievalCoordinateAliases'

/** Real native document adapters supply both coordinate aliases. No evaluator,
 * provider output, stored plan, result, permission or database is manufactured. */
function sample() {
  const original = Buffer.from('PRESSURE_ROW Pressure😀 is 12 kPa.\n\nTHERMAL_ROW Thermal limit is 40 C.\n'),
    revisionId = uuidv7(),
    rootRef = { vaultId: 'coordinate-leaf', entityType: 'source' as const, entityId: 'retained-original' },
    ir = documentSourceIR(documentTextArtifact(original, 'txt'), {
      rootRef,
      snapshotHash: payloadHash(original),
      revisionId,
      parserProfileId: uuidv7()
    }),
    units = deriveDocumentUnits(ir),
    take = (marker: string) => {
      const node = ir.nodes.find((node) => node.text?.includes(marker))!,
        unit = units.find((unit) => unit.unitId === node.id)!,
        text = unit.orderedSpans.find((span) => span.location.kind === 'text')!,
        native = unit.orderedSpans.find((span) => span.location.kind === 'native')!
      return { node, unit, text, native }
    }
  return { ir, original, revisionId, rootRef, pressure: take('PRESSURE_ROW'), thermal: take('THERMAL_ROW') }
}
function gold(span: SourceSpanRef, required: SourceSpanRef[] = []): GoldAtom {
  return {
    id: uuidv7(),
    datasetSourceKey: 'retained-original',
    rootRef: span.rootRef as OriginalAnchor['rootRef'],
    originalHash: span.sourceSnapshotHash,
    nativeSpans: [originalRetrievalAnchor(span)!],
    fact: 'Coordinate availability only; not factual or semantic judgment.',
    fieldAssertions: [],
    requiredContext: required.map((span) => ({
      spans: [originalRetrievalAnchor(span)!],
      condition: 'Required original context',
      headers: [],
      units: []
    })),
    equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
    humanOrigin: {
      authorRef: 'controlled-coordinate-fixture',
      confirmedAt: 1,
      basis: 'Engineering coordinates, not human quality acceptance'
    }
  }
}
function anchors(ir: SourceIR, unit: SemanticUnit) {
  const proof = createRetrievalCoordinateAliases(ir).forUnit(unit),
    redundant = new Set<OriginalAnchor>(),
    selected = unit.orderedSpans.flatMap((span) => {
      const anchor = originalRetrievalAnchor(span)
      if (!anchor) return []
      if (proof.has(span)) redundant.add(anchor)
      return [anchor]
    })
  return { selected, redundant }
}
function match(ir: SourceIR, unit: SemanticUnit, atom: GoldAtom) {
  const { selected, redundant } = anchors(ir, unit)
  return matchGoldEvidence(atom, retrievalAnchorsForGold(atom, selected, redundant))
}
it('keeps a different original text range missing after proving that the actual whole native record is only a same-node alias', () => {
  const { ir, original, pressure, thermal } = sample(),
    target = gold(thermal.text),
    raw = anchors(ir, pressure.unit).selected
  expect(raw.map((span) => span.location.kind)).toEqual(['text', 'native'])
  expect(matchGoldEvidence(target, raw).state).toBe('incomparable')
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit)).toEqual(new Set([pressure.native]))
  expect(match(ir, pressure.unit, target).state).toBe('missing')
  expect(match(ir, pressure.unit, gold(pressure.text)).state).toBe('covered')
  expect(original.toString()).toContain('THERMAL_ROW')
})
it('uses the actual nonzero canonical interval without confusing it with original text offsets, independently of alias order', () => {
  const { ir, pressure, thermal } = sample(),
    map = ir.sourceMaps.find((map) => map.nativeSpan.unitId === thermal.node.id)!
  expect(map.canonicalStart).toBeGreaterThan(0)
  expect(thermal.text.location.kind).toBe('text')
  if (thermal.text.location.kind !== 'text') throw new Error('ACTUAL_ORIGINAL_TEXT_REQUIRED')
  expect(map.canonicalStart).not.toBe(thermal.text.location.start)
  thermal.unit.orderedSpans.reverse()
  expect(match(ir, thermal.unit, gold(pressure.text)).state).toBe('missing')
  expect(match(ir, thermal.unit, gold(thermal.text)).state).toBe('covered')
  const textMap = createSourceTextMap(ir)
  for (const span of thermal.unit.orderedSpans) span.textRange = textMap.resolve(span).span.textRange
  expect(createRetrievalCoordinateAliases(ir).forUnit(thermal.unit)).toEqual(new Set([thermal.native]))
})
it('does not drop native gold or native required context and still requires a different text context', () => {
  const { ir, pressure, thermal } = sample(),
    { selected, redundant } = anchors(ir, pressure.unit),
    native = gold(pressure.native),
    mixed = gold(pressure.text, [pressure.native]),
    missingContext = gold(pressure.text, [thermal.text])
  expect(retrievalAnchorsForGold(native, selected, redundant)).toBe(selected)
  expect(matchGoldEvidence(native, selected).state).toBe('covered')
  expect(retrievalAnchorsForGold(mixed, selected, redundant)).toBe(selected)
  expect(match(ir, pressure.unit, mixed).state).toBe('covered')
  expect(match(ir, pressure.unit, missingContext)).toMatchObject({ state: 'missing', missingRequiredContext: [0] })
  expect(match(ir, pressure.unit, gold(pressure.text, [thermal.native])).state).toBe('incomparable')
})
it.each(['root', 'hash', 'revision', 'location_revision', 'unit', 'view', 'record'] as const)(
  'does not certify a selected native alias with a different %s identity',
  (axis) => {
    const { ir, pressure, thermal } = sample(),
      alias = pressure.native
    if (axis === 'root') alias.rootRef = { ...alias.rootRef, entityId: 'another-original' }
    if (axis === 'hash') alias.sourceSnapshotHash = 'b'.repeat(64)
    if (axis === 'revision') alias.revisionId = alias.location.revisionId = uuidv7()
    if (axis === 'location_revision') alias.location.revisionId = uuidv7()
    if (axis === 'unit') alias.unitId = thermal.node.id
    if (axis === 'view') alias.view = 'original'
    if (axis === 'record' && alias.location.kind === 'native') alias.location.recordId = 'another-record'
    expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
  }
)
it.each(['text', 'native'] as const)('keeps a partial %s alias unproved instead of widening it to the complete original node', (kind) => {
  const { ir, pressure } = sample(),
    span = kind === 'text' ? pressure.text : pressure.native
  span.textRange = createSourceTextMap(ir).slice(span.unitId, 0, 5).span.textRange
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
})
it.each(['missing', 'duplicate', 'canonical', 'original', 'hash', 'node'] as const)('keeps a %s source-map proof unavailable', (change) => {
  const { ir, pressure } = sample(),
    map = ir.sourceMaps.find((map) => map.nativeSpan.unitId === pressure.node.id)!
  if (change === 'missing') ir.sourceMaps = ir.sourceMaps.filter((item) => item !== map)
  if (change === 'duplicate') ir.sourceMaps.push(structuredClone(map))
  if (change === 'canonical') map.canonicalEnd--
  if (change === 'original' && map.nativeSpan.location.kind === 'text') map.nativeSpan.location.end--
  if (change === 'hash') map.nativeSpan.sourceSnapshotHash = 'b'.repeat(64)
  if (change === 'node') ir.nodes.push(structuredClone(pressure.node))
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
})
it.each(['page', 'image', 'media'] as const)('retains unknown for a same-node %s frame in addition to its text/native pair', (kind) => {
  const { ir, pressure, thermal, revisionId } = sample(),
    position = { revisionId, precision: 'unit' as const, validationStatus: 'verified' as const },
    location: SourceLocation =
      kind === 'page'
        ? { ...position, kind, page: 1 }
        : kind === 'image'
          ? { ...position, kind: 'page', page: 1, rects: [{ x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' }] }
          : { ...position, kind, startMs: 0, endMs: 100, frame: 2 },
    extra = { ...structuredClone(pressure.native), location }
  pressure.node.nativeRefs.push(extra)
  pressure.unit.nativeRefs.push(extra)
  pressure.unit.orderedSpans.push(extra)
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
  expect(match(ir, pressure.unit, gold(thermal.text)).state).toBe('incomparable')
})
it('does not borrow a comparable text span from another selected native unit', () => {
  const { ir, pressure, thermal } = sample()
  pressure.unit.orderedSpans = [thermal.text, pressure.native]
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
})
it('does not treat a whole canonical range as proof for different original text coordinates', () => {
  const { ir, pressure } = sample()
  pressure.text.textRange = createSourceTextMap(ir).resolve(pressure.text).span.textRange
  if (pressure.text.location.kind !== 'text') throw new Error('ACTUAL_ORIGINAL_TEXT_REQUIRED')
  pressure.text.location.start++
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
})
it('leaves oversized selected alias sets unproved without expanding the whole source-map derivation', () => {
  const { ir, pressure } = sample(),
    originalSpans = pressure.unit.orderedSpans
  pressure.unit.orderedSpans = Array.from({ length: 8193 }, () => pressure.native)
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
  pressure.unit.orderedSpans = originalSpans
  ir.sourceMaps = Array.from({ length: 100001 }, () => ir.sourceMaps[0])
  expect(createRetrievalCoordinateAliases(ir).forUnit(pressure.unit).size).toBe(0)
})
