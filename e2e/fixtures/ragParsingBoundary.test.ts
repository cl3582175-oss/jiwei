import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { jsonToYState } from '../../src/main/lib/yjson'
import { createNativeNoteArtifact, buildNativeUnits } from '../../src/main/services/parsers/nativeUnits'
import { nativeHash } from '../../src/main/services/parsers/nativeDocument'
import { createSourceTextMap } from '../../src/main/lib/sourceSpans'
import { validateDraftPatches } from '../../src/main/services/knowledgeHealth/draftValidation'
import { deriveLogicalUnits } from '../../src/main/services/parsers/logicalUnits'
import type { HealthPatch } from '../../src/shared/knowledgeHealth'
import { documentTextArtifact } from '../../src/main/services/parsers/documentText'
import { buildDocumentResults } from '../../src/main/services/parsers/documentPipeline'

function original() {
  const state = jsonToYState({
      type: 'doc',
      content: ['甲😀A', '乙😀BC'].map((text, index) => ({
        type: 'paragraph',
        attrs: { id: 'boundary-original-' + index },
        content: [{ type: 'text', text }]
      }))
    }),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(createNativeNoteArtifact('note', state), {
      rootRef: { vaultId: 'boundary-ui', entityType: 'note', entityId: 'note' },
      snapshotHash: nativeHash(state),
      parserProfileId: uuidv7(),
      revisionId
    }),
    nodes = ['甲😀A', '乙😀BC'].map((text) => parsed.sourceIR.nodes.find((node) => node.text === text)!),
    units = nodes.map((node) => parsed.semanticUnits.find((unit) => unit.unitId === node.id)!)
  if (units.some((unit) => !unit)) throw new Error('Expected actual native paragraph owners')
  return { ...parsed, units, revisionId, recipeId: uuidv7() }
}

it('moves an original boundary by Unicode codepoints and materializes two complete groups through the real validator and derivation', async () => {
  const { parsingBoundary } = await import('../../src/renderer/src/features/knowledgeHealth/parsingModel'),
    parsed = original(),
    before = JSON.stringify(parsed.sourceIR),
    plan = await parsingBoundary(parsed.sourceIR, parsed.units[0], parsed.units[1], 5),
    patch: HealthPatch = {
      type: 'chunk_boundary',
      operationId: uuidv7(),
      baseRevisionId: parsed.revisionId,
      anchor: plan.anchor,
      beforeHash: plan.beforeHash,
      unitRefs: plan.unitRefs,
      newSpanSet: plan.newSpanSet,
      newUnitSpanSets: plan.newUnitSpanSets,
      coverageExplanation: 'Authored original boundary review'
    },
    map = createSourceTextMap(parsed.sourceIR),
    validated = validateDraftPatches(parsed.sourceIR, parsed.semanticUnits, [patch], () => {}, parsed.recipeId)
  expect(plan.originalBoundary).toBe(3)
  expect(plan.totalCharacters).toBe(7)
  expect(plan.after).toEqual(['甲😀A乙😀', 'BC'])
  expect(plan.newUnitSpanSets.map((group) => group.map((span) => map.resolve(span).text).join(''))).toEqual(['甲😀A乙😀', 'BC'])
  const derived = await deriveLogicalUnits(
    {
      sourceIR: parsed.sourceIR,
      semanticUnits: parsed.semanticUnits,
      recipeId: parsed.recipeId,
      revisionId: parsed.revisionId,
      constraints: validated.flatMap((item) => item.boundaries)
    },
    { assertCurrent() {} }
  )
  expect(derived.status).toBe('ready')
  if (derived.status !== 'ready') throw new Error('Actual boundary derivation unavailable')
  const groups = derived.units.filter((unit) => unit.manualConstraintRefs.length && unit.projectionRole !== 'navigation')
  expect(groups.map((unit) => unit.orderedSpans.map((span) => map.resolve(span).text).join(''))).toEqual(['甲😀A乙😀', 'BC'])
  expect(JSON.stringify(parsed.sourceIR)).toBe(before)
})

it('refuses empty results, mixed sources, overlapping owners and missing original range maps before a boundary can enter the draft', async () => {
  const { parsingBoundary } = await import('../../src/renderer/src/features/knowledgeHealth/parsingModel'),
    parsed = original(),
    [a, b] = parsed.units
  for (const at of [0, 7, -1, 1.5, NaN]) await expect(parsingBoundary(parsed.sourceIR, a, b, at)).rejects.toThrow('INVALID_INPUT')
  await expect(parsingBoundary(parsed.sourceIR, a, a, 1)).rejects.toThrow('INVALID_INPUT')
  await expect(parsingBoundary(parsed.sourceIR, b, a, 1)).rejects.toThrow('INVALID_INPUT')
  const foreign = structuredClone(b)
  foreign.orderedSpans[0].rootRef.entityId = 'another-note'
  await expect(parsingBoundary(parsed.sourceIR, a, foreign, 1)).rejects.toThrow('INVALID_INPUT')
  const unavailable = structuredClone(parsed.sourceIR)
  unavailable.sourceMaps = []
  await expect(parsingBoundary(unavailable, a, b, 1)).rejects.toThrow('BOUNDARY_RANGE_UNAVAILABLE')
})

it('counts verified native aliases once when moving an ordinary imported text boundary', async () => {
  const { parsingBoundary } = await import('../../src/renderer/src/features/knowledgeHealth/parsingModel'),
    bytes = Buffer.from('甲😀A\n\n乙😀BC'),
    revisionId = uuidv7(),
    recipeId = uuidv7(),
    result = buildDocumentResults(documentTextArtifact(bytes, 'txt'), {
      rootRef: { vaultId: 'boundary-ui', entityType: 'source', entityId: 'text' },
      snapshotHash: nativeHash(bytes),
      parserProfileId: uuidv7(),
      revisionId,
      recipeId,
      sourceEpoch: 1,
      policyEpoch: 1,
      embeddingProfileId: null
    }),
    ir = result.sourceIR.data!,
    units = result.semanticUnits.data!,
    content = ['甲😀A', '乙😀BC'].map((text) => units.find((unit) => ir.nodes.find((node) => node.id === unit.unitId)?.text === text)!)
  expect(content.every((unit) => unit.orderedSpans.length === 2)).toBe(true)
  const plan = await parsingBoundary(ir, content[0], content[1], 5)
  expect(plan.originalBoundary).toBe(3)
  expect(plan.totalCharacters).toBe(7)
  expect(plan.before).toEqual(['甲😀A', '乙😀BC'])
  expect(plan.after).toEqual(['甲😀A乙😀', 'BC'])
  expect(plan.anchor.location.precision).toBe('exact')
  const patch: HealthPatch = {
    type: 'chunk_boundary',
    operationId: uuidv7(),
    baseRevisionId: revisionId,
    anchor: plan.anchor,
    beforeHash: plan.beforeHash,
    unitRefs: plan.unitRefs,
    newSpanSet: plan.newSpanSet,
    newUnitSpanSets: plan.newUnitSpanSets,
    coverageExplanation: 'Actual native aliases are one original range'
  }
  expect(validateDraftPatches(ir, units, [patch], () => {}, recipeId)).toHaveLength(1)
  const foreign = structuredClone(content[1])
  foreign.orderedSpans[1].sourceSnapshotHash = 'f'.repeat(64)
  await expect(parsingBoundary(ir, content[0], foreign, 5)).rejects.toThrow('INVALID_INPUT')
})
