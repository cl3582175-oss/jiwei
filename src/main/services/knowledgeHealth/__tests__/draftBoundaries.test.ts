import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { payloadHash } from '../../../db/derivedPayloads'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { deriveLogicalUnits } from '../../parsers/logicalUnits'
import { validateDraftPatches } from '../draftValidation'
import { PatchSchema } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { DocNode } from '@shared/types'

function source(content: DocNode[]) {
  const state = jsonToYState({ type: 'doc', content }),
    revisionId = uuidv7(),
    recipeId = uuidv7(),
    parsed = buildNativeUnits(createNativeNoteArtifact('native', state), {
      rootRef: { vaultId: 'boundary-engineering', entityType: 'note', entityId: 'native' },
      snapshotHash: payloadHash(state),
      parserProfileId: uuidv7(),
      revisionId
    }),
    map = createSourceTextMap(parsed.sourceIR)
  return { ...parsed, revisionId, recipeId, map }
}
const paragraph = (text: string, id: string): DocNode => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] })

it('can toggle and merge content siblings sharing an original leaf after a real logical split', async () => {
  const input = source([paragraph('甲😀乙丙', 'paragraph')]),
    node = input.sourceIR.nodes.find((node) => node.text === '甲😀乙丙')!,
    full = input.map.slice(node.id, 0, 4).span,
    left = input.map.slice(node.id, 0, 2).span,
    right = input.map.slice(node.id, 2, 4).span,
    split = {
      id: uuidv7(),
      operationId: uuidv7(),
      baseRevisionId: input.revisionId,
      anchors: [full],
      beforeHash: payloadHash('甲😀乙丙'),
      intent: { type: 'must_separate' as const, left, right }
    },
    plan = await deriveLogicalUnits(
      {
        sourceIR: input.sourceIR,
        semanticUnits: input.semanticUnits,
        revisionId: input.revisionId,
        recipeId: input.recipeId,
        constraints: [split]
      },
      { assertCurrent() {} }
    )
  expect(plan.status).toBe('ready')
  if (plan.status !== 'ready') throw new Error('test setup')
  const children = plan.units.filter((unit) => unit.projectionRole === 'content'),
    toggle: HealthPatch = {
      type: 'chunk_toggle',
      operationId: uuidv7(),
      baseRevisionId: input.revisionId,
      anchor: left,
      beforeHash: payloadHash('甲😀'),
      semanticUnitRef: left,
      enabled: false,
      reason: 'HUMAN_REVIEW'
    },
    merge: HealthPatch = {
      type: 'chunk_merge',
      operationId: uuidv7(),
      baseRevisionId: input.revisionId,
      anchor: left,
      beforeHash: payloadHash('甲😀'),
      semanticUnitRefs: [left, right],
      structuralDisposition: 'same_structure'
    }
  expect(PatchSchema.safeParse(merge).success).toBe(true)
  const changed = validateDraftPatches(input.sourceIR, plan.units, [toggle], () => {}, input.recipeId)
  expect(changed[0].affectedUnitIds).toContain(children[0].unitId)
  expect(changed[0].affectedUnitIds).not.toContain(children[1].unitId)
  const normalized = validateDraftPatches(input.sourceIR, plan.units, [merge], () => {}, input.recipeId),
    combined = await deriveLogicalUnits(
      {
        sourceIR: input.sourceIR,
        semanticUnits: plan.units,
        revisionId: input.revisionId,
        recipeId: input.recipeId,
        constraints: normalized.flatMap((item) => item.boundaries)
      },
      { assertCurrent() {} }
    )
  expect(combined.status).toBe('ready')
  if (combined.status === 'ready')
    expect(
      combined.units
        .filter((unit) => unit.projectionRole === 'content')
        .flatMap((unit) => unit.orderedSpans)
        .map((span) => input.map.resolve(span).text)
        .join('')
    ).toBe('甲😀乙丙')
})

it.each(['codeBlock', 'listItem', 'tableCell'])(
  'rejects chunk_boundary inside original %s and explicit-reparent across incompatible units',
  (kind) => {
    const first: DocNode = {
        type: kind,
        attrs: { id: 'hard' },
        content: [kind === 'codeBlock' ? { type: 'text', text: 'abcd' } : paragraph('abcd', 'inner')]
      },
      content =
        kind === 'tableCell'
          ? [
              { type: 'table', attrs: { id: 'table' }, content: [{ type: 'tableRow', attrs: { id: 'row' }, content: [first] }] },
              paragraph('efgh', 'other')
            ]
          : [first, paragraph('efgh', 'other')],
      input = source(content),
      a = input.sourceIR.nodes.find((node) => node.text === 'abcd')!,
      b = input.sourceIR.nodes.find((node) => node.text === 'efgh')!,
      anchor = input.map.slice(a.id, 0, 4).span,
      other = input.map.slice(b.id, 0, 4).span,
      common = { operationId: uuidv7(), baseRevisionId: input.revisionId, anchor, beforeHash: payloadHash('abcd') },
      boundary: HealthPatch = {
        ...common,
        type: 'chunk_boundary',
        unitRefs: [anchor, other],
        newSpanSet: [input.map.slice(a.id, 0, 2).span, input.map.slice(a.id, 2, 4).span, other],
        coverageExplanation: 'PRESERVE_ORIGINAL'
      },
      merge: HealthPatch = {
        ...common,
        type: 'chunk_merge',
        semanticUnitRefs: [anchor, other],
        structuralDisposition: 'explicit_reparent',
        targetParentRef: input.sourceIR.nodes.find((node) => node.parentId === null)!.nativeRefs[0]
      }
    expect(() => validateDraftPatches(input.sourceIR, input.semanticUnits, [boundary], () => {}, input.recipeId)).toThrow('INVALID_INPUT')
    expect(() => validateDraftPatches(input.sourceIR, input.semanticUnits, [merge], () => {}, input.recipeId)).toThrow('INVALID_INPUT')
  }
)

it('rejects contradictory relative reading order after validating the whole draft', () => {
  const input = source([paragraph('a', 'p-a'), paragraph('b', 'p-b')]),
    ir = input.sourceIR,
    root = ir.nodes.find((node) => node.parentId === null)!,
    refs = ['a', 'b'].map((text) => {
      const leaf = ir.nodes.find((node) => node.text === text)!
      return { anchor: input.map.slice(leaf.id, 0, 1).span, container: ir.nodes.find((node) => node.id === leaf.parentId)!.nativeRefs[0] }
    }),
    move = (from: number, to: number): HealthPatch => ({
      type: 'layout_order',
      operationId: uuidv7(),
      baseRevisionId: input.revisionId,
      anchor: refs[from].anchor,
      beforeHash: payloadHash(from ? 'b' : 'a'),
      unitRef: refs[from].container,
      targetParentRef: root.nativeRefs[0],
      position: { type: 'before', adjacentRef: refs[to].container }
    })
  expect(() => validateDraftPatches(ir, input.semanticUnits, [move(0, 1), move(1, 0)], () => {}, input.recipeId)).toThrow('INVALID_INPUT')
  expect(validateDraftPatches(ir, input.semanticUnits, [move(1, 0)], () => {}, input.recipeId)).toHaveLength(1)
})

it('retains corrected native aliases when the canonical map also retains the original view', () => {
  const input = source([paragraph('corrected', 'human-block')]),
    humanIR = {
      ...input.sourceIR,
      nodes: input.sourceIR.nodes.map((node) => ({
        ...node,
        nativeRefs: [...node.nativeRefs, ...node.nativeRefs.map((span) => ({ ...span, view: 'corrected' as const }))]
      }))
    },
    humanUnits = JSON.parse(
      JSON.stringify(input.semanticUnits, (key, value) => (key === 'view' && value === 'original' ? 'corrected' : value))
    ) as typeof input.semanticUnits,
    map = createSourceTextMap(humanIR),
    node = humanIR.nodes.find((node) => node.text === 'corrected')!,
    anchor = { ...map.slice(node.id, 0, 9).span, view: 'corrected' as const },
    patch: HealthPatch = {
      type: 'chunk_toggle',
      operationId: uuidv7(),
      baseRevisionId: input.revisionId,
      anchor,
      beforeHash: payloadHash('corrected'),
      semanticUnitRef: anchor,
      enabled: false,
      reason: 'HUMAN_REVIEW'
    }
  expect(validateDraftPatches(humanIR, humanUnits, [patch], () => {}, input.recipeId)[0].anchors[0].view).toBe('corrected')
})
