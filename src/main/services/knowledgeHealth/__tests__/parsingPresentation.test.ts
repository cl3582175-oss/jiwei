import { expect, it, vi } from 'vitest'
import type { SemanticUnit, SourceIR, SourceSpanRef } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { v7 as uuidv7 } from 'uuid'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { payloadHash } from '../../../db/derivedPayloads'

it('uses the authoritative parser ranges and hashes for CRLF and supplementary Unicode without changing native identities', async () => {
  // Load the real browser helper across separate node/web TypeScript projects.
  // Each project still typechecks its own implementation; no source is copied.
  const { parsingAnchor, parsingSpanText, draftText } = await vi.importActual<{
    parsingAnchor(
      ir: SourceIR,
      value: SourceIR['nodes'][number] | SourceSpanRef
    ): Promise<{ span: SourceSpanRef; text: string; beforeHash: string }>
    parsingSpanText(ir: SourceIR, span: SourceSpanRef): string
    draftText(ir: SourceIR, node: SourceIR['nodes'][number], patches: HealthPatch[]): string
  }>('../../../../renderer/src/features/knowledgeHealth/parsingModel')
  const state = jsonToYState({
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: 'native-span' }, content: [{ type: 'text', text: '甲😀\r\n乙丙' }] }]
    }),
    artifact = createNativeNoteArtifact('note', state),
    parsed = buildNativeUnits(artifact, {
      rootRef: { vaultId: 'model-fixture', entityType: 'note', entityId: 'note' },
      snapshotHash: payloadHash(state),
      parserProfileId: uuidv7(),
      revisionId: uuidv7()
    }),
    ir = parsed.sourceIR,
    node = ir.nodes.find((node) => node.text?.includes('😀'))!,
    map = createSourceTextMap(ir),
    expected = map.resolve(node.nativeRefs[0]),
    actual = await parsingAnchor(ir, node)
  expect(actual.span).toEqual(expected.span)
  expect(actual.text).toBe(expected.text)
  expect(actual.beforeHash).toBe(payloadHash(expected.text))
  const part = map.slice(node.id, 1, 2)
  expect(parsingSpanText(ir, part.span)).toBe('😀')
  expect(await parsingAnchor(ir, part.span)).toMatchObject({ span: part.span, text: '😀', beforeHash: payloadHash('😀') })
  expect(
    draftText(ir, node, [
      {
        type: 'text_correct',
        operationId: uuidv7(),
        baseRevisionId: part.span.revisionId,
        anchor: part.span,
        targetSpan: part.span,
        beforeHash: payloadHash('😀'),
        replacementText: '新😀内容',
        reason: 'HUMAN_CORRECTION'
      }
    ])
  ).toBe('甲新😀内容\r\n乙丙')
  expect(node.text).toBe('甲😀\r\n乙丙')
})

it('counts overlapping original characters once and keeps unmeasured overlap unknown', async () => {
  const view = await vi.importActual<{
      parsingOverlap?: (ir: SourceIR, unit: SemanticUnit, units: SemanticUnit[]) => number | null
    }>('../../../../renderer/src/features/knowledgeHealth/parsingModel'),
    state = jsonToYState({
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: 'overlap' }, content: [{ type: 'text', text: '甲😀乙丙丁' }] }]
    }),
    parsed = buildNativeUnits(createNativeNoteArtifact('note', state), {
      rootRef: { vaultId: 'model-fixture', entityType: 'note', entityId: 'note' },
      snapshotHash: payloadHash(state),
      parserProfileId: uuidv7(),
      revisionId: uuidv7()
    }),
    ir = parsed.sourceIR,
    node = ir.nodes.find((node) => node.text === '甲😀乙丙丁')!,
    map = createSourceTextMap(ir),
    base = parsed.semanticUnits.find((unit) => unit.orderedSpans.some((span) => span.unitId === node.id))!,
    unit = (id: string, start: number, end: number): SemanticUnit => ({
      ...base,
      unitId: id,
      orderedSpans: [map.slice(node.id, start, end).span],
      projectionRole: 'content'
    }),
    selected = unit('selected', 0, 4),
    others = [unit('overlap-1', 1, 3), unit('overlap-2', 2, 4), unit('disjoint', 4, 5)]
  expect(view.parsingOverlap).toBeTypeOf('function')
  expect(view.parsingOverlap!(ir, selected, [selected, ...others])).toBe(3)
  expect(view.parsingOverlap!(ir, selected, [selected, { ...others[0], projectionRole: 'navigation' }])).toBe(0)
  const missing = { ...others[0], orderedSpans: [{ ...others[0].orderedSpans[0], unitId: 'unmapped' }] }
  expect(view.parsingOverlap!(ir, selected, [selected, missing])).toBeNull()
})
