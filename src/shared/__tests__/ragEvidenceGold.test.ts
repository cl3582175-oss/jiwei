import { describe, expect, it } from 'vitest'
import type { GoldAtom, OriginalAnchor } from '../ragCore'

const root = { vaultId: 'gold-vault', entityType: 'source' as const, entityId: 'original' }
const hash = 'a'.repeat(64)
const anchor = (start: number, end: number): OriginalAnchor => ({
  rootRef: root,
  originalHash: hash,
  location: { kind: 'text', start, end, precision: 'exact' }
})
const gold: GoldAtom = {
  id: '00000000-0000-7000-8000-000000000001',
  datasetSourceKey: 'original-v1',
  rootRef: root,
  originalHash: hash,
  nativeSpans: [anchor(0, 10)],
  fact: 'The limit is 12 mm, under the specified temperature condition.',
  fieldAssertions: [{ field: 'limit', expected: 12, unit: 'mm' }],
  requiredContext: [
    { spans: [anchor(20, 30)], condition: 'Temperature is below 40 C.', headers: ['Operating condition'], units: ['C'] },
    { spans: [anchor(40, 42)], condition: 'The limit is expressed in millimetres.', headers: ['Limit'], units: ['mm'] }
  ],
  equivalencePolicy: { version: '1', acceptedExpressions: ['12 millimetres'] },
  humanOrigin: { authorRef: 'engineering-human-fixture', confirmedAt: 2, basis: 'Synthetic unit contract, not real human gold' }
}

async function api() {
  const value = await import('../ragEvidenceGold').catch(() => null)
  expect(value?.matchGoldEvidence, 'original-span gold matching must exist independently of E2E fixtures').toBeTypeOf('function')
  return value!
}

describe('candidate-independent original gold', () => {
  it('gives one whole span and a union of split spans the same coverage without changing the gold', async () => {
    const { matchGoldEvidence } = await api()
    const before = JSON.stringify(gold)
    const whole = matchGoldEvidence(gold, [anchor(0, 42)])
    const split = matchGoldEvidence(gold, [anchor(0, 4), anchor(4, 10), anchor(20, 25), anchor(25, 30), anchor(40, 42)])
    expect(whole).toMatchObject({ state: 'covered', semanticJudgment: 'not_performed', missingNativeSpans: [], missingRequiredContext: [] })
    expect(split).toEqual(whole)
    expect(JSON.stringify(gold)).toBe(before)
  })

  it('does not lose required conditions, table headers or units when the main proposition is covered', async () => {
    const { matchGoldEvidence } = await api()
    expect(matchGoldEvidence(gold, [anchor(0, 10), anchor(40, 42)])).toMatchObject({ state: 'missing', missingRequiredContext: [0] })
    expect(matchGoldEvidence(gold, [anchor(0, 10), anchor(20, 30)])).toMatchObject({ state: 'missing', missingRequiredContext: [1] })
  })

  it('does not hide gaps by adding lengths, duplicate hits or evidence from another original', async () => {
    const { matchGoldEvidence } = await api()
    const atom = { ...gold, requiredContext: [] }
    expect(matchGoldEvidence(atom, [anchor(0, 4), anchor(0, 4), anchor(5, 10)])).toMatchObject({
      state: 'missing',
      missingNativeSpans: [0]
    })
    expect(matchGoldEvidence(atom, [anchor(0, 5), { ...anchor(5, 10), originalHash: 'b'.repeat(64) }]).state).toBe('missing')
    expect(matchGoldEvidence(atom, [{ ...anchor(0, 10), rootRef: { ...root, entityId: 'same-title-different-file' } }]).state).toBe(
      'missing'
    )
    expect(matchGoldEvidence(atom, [{ ...anchor(0, 10), originalHash: 'b'.repeat(64) }]).state).toBe('missing')
  })

  it('reports unmapped OCR/page coordinates and unknown original positions as incomparable', async () => {
    const { matchGoldEvidence } = await api()
    const atom = { ...gold, requiredContext: [] }
    const ocr: OriginalAnchor = { ...anchor(0, 10), location: { kind: 'page', page: 1, precision: 'source' } }
    expect(matchGoldEvidence(atom, [ocr])).toMatchObject({ state: 'incomparable', incomparableNativeSpans: [0] })
    expect(
      matchGoldEvidence(
        { ...atom, nativeSpans: [{ ...anchor(0, 10), location: { kind: 'text', start: 0, end: 10, precision: 'unknown' } }] },
        [anchor(0, 10)]
      ).state
    ).toBe('incomparable')
    expect(matchGoldEvidence(atom, [anchor(0, 10), ocr]).state).toBe('covered')
  })

  it('unions sheet rectangles exactly and never crosses sheet identity or leaves a cell gap', async () => {
    const { matchGoldEvidence } = await api()
    const sheet = (region: string, sheetId = 'sheet-1'): OriginalAnchor => ({
      ...anchor(0, 10),
      location: { kind: 'sheet', sheetId, region, precision: 'exact' }
    })
    const atom = { ...gold, nativeSpans: [sheet('A1:B2')], requiredContext: [] }
    expect(matchGoldEvidence(atom, [sheet('A1:A2'), sheet('B1:B2')]).state).toBe('covered')
    expect(matchGoldEvidence(atom, [sheet('A1:A2'), sheet('B1')]).state).toBe('missing')
    expect(matchGoldEvidence(atom, [sheet('A1:B2', 'sheet-2')]).state).toBe('missing')
  })

  it('requires both stable code byte coverage and line coverage', async () => {
    const { matchGoldEvidence } = await api()
    const code = (byteStart: number, byteEnd: number, lineStart: number, lineEnd: number): OriginalAnchor => ({
      ...anchor(0, 10),
      location: { kind: 'code', byteStart, byteEnd, lineStart, lineEnd, precision: 'exact' }
    })
    const atom = { ...gold, nativeSpans: [code(0, 20, 1, 2)], requiredContext: [] }
    expect(matchGoldEvidence(atom, [code(0, 10, 1, 1), code(10, 20, 2, 2)]).state).toBe('covered')
    expect(matchGoldEvidence(atom, [code(0, 20, 3, 4)]).state).toBe('missing')
  })

  it('keeps field paths typed and field offsets bound to their own native field', async () => {
    const { matchGoldEvidence } = await api()
    const field = (fieldPath: (string | number)[], start = 0, end = 10): OriginalAnchor => ({
      ...anchor(0, 10),
      location: { kind: 'field', fieldPath, start, end, precision: 'exact' }
    })
    const atom = { ...gold, nativeSpans: [field(['rows', 1, 'limit'])], requiredContext: [] }
    expect(matchGoldEvidence(atom, [field(['rows', 1, 'limit'], 0, 5), field(['rows', 1, 'limit'], 5, 10)]).state).toBe('covered')
    expect(matchGoldEvidence(atom, [field(['rows', '1', 'limit'])]).state).toBe('missing')
  })

  it('unions normalized page boxes and refuses to assume a mapping from original pixels', async () => {
    const { matchGoldEvidence } = await api()
    const page = (x: number, width: number, coordinateSystem: 'normalized' | 'original' = 'normalized'): OriginalAnchor => ({
      ...anchor(0, 10),
      location: { kind: 'page', page: 1, rects: [{ x, y: 0, width, height: 1, coordinateSystem }], precision: 'exact' }
    })
    const atom = { ...gold, nativeSpans: [page(0, 1)], requiredContext: [] }
    expect(matchGoldEvidence(atom, [page(0, 0.5), page(0.5, 0.5)]).state).toBe('covered')
    expect(matchGoldEvidence(atom, [page(0, 1, 'original')]).state).toBe('incomparable')
    expect(matchGoldEvidence(atom, [{ ...anchor(0, 10), location: { kind: 'page', page: 1, precision: 'unit' } }]).state).toBe('covered')
  })

  it('keeps each declared page coordinate frame comparable independently', async () => {
    const { matchGoldEvidence } = await api()
    const normalized = { x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' as const }
    const pixels = { x: 0, y: 0, width: 600, height: 800, coordinateSystem: 'original' as const }
    const expected: OriginalAnchor = {
      ...anchor(0, 10),
      location: { kind: 'page', page: 1, rects: [normalized, pixels], precision: 'exact' }
    }
    const partial: OriginalAnchor = { ...expected, location: { kind: 'page', page: 1, rects: [pixels], precision: 'exact' } }
    const atom = { ...gold, nativeSpans: [expected], requiredContext: [] }
    expect(matchGoldEvidence(atom, [partial]).state).toBe('incomparable')
    expect(matchGoldEvidence(atom, [{ ...expected, location: { kind: 'page', page: 1, precision: 'unit' } }]).state).toBe('covered')
  })

  it.each([
    { kind: 'native', recordId: 'record-1', blockId: 'block-1', precision: 'unit' },
    { kind: 'message', messageId: 'message-1', threadId: 'thread-1', precision: 'unit' },
    { kind: 'media', startMs: 0, endMs: 1000, precision: 'exact' },
    { kind: 'slide', slide: 1, shapeId: 'shape-1', precision: 'unit' },
    { kind: 'image', region: { x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' }, precision: 'exact' }
  ] as const)('matches the existing $kind native coordinate without candidate IDs', async (location) => {
    const { matchGoldEvidence } = await api()
    const span: OriginalAnchor = { ...anchor(0, 10), location }
    expect(matchGoldEvidence({ ...gold, nativeSpans: [span], requiredContext: [] }, [span]).state).toBe('covered')
  })

  it('never promotes an empty or whole-source coordinate into measured coverage', async () => {
    const { matchGoldEvidence } = await api()
    for (const location of [
      { kind: 'text', start: 0, end: 0, precision: 'exact' },
      { kind: 'text', start: 0, end: 10, precision: 'source' }
    ] as const) {
      const span: OriginalAnchor = { ...anchor(0, 10), location }
      expect(matchGoldEvidence({ ...gold, nativeSpans: [span], requiredContext: [] }, [span]).state).toBe('incomparable')
    }
  })

  it('does not call overflowing original geometry comparable merely because its input coordinates are individually finite', async () => {
    const { matchGoldEvidence } = await api()
    const span: OriginalAnchor = {
      ...anchor(0, 10),
      location: {
        kind: 'image',
        region: { x: Number.MAX_VALUE, y: 0, width: Number.MAX_VALUE, height: 1, coordinateSystem: 'original' },
        precision: 'exact'
      }
    }
    expect(matchGoldEvidence({ ...gold, nativeSpans: [span], requiredContext: [] }, [span]).state).toBe('incomparable')
  })

  it('fails explicitly on excessive union work instead of hanging Main or dropping evidence to obtain a score', async () => {
    const { matchGoldEvidence } = await api()
    const rectangle = (x: number, width: number): OriginalAnchor => ({
      ...anchor(0, 10),
      location: { kind: 'image', region: { x, y: 0, width, height: 1, coordinateSystem: 'normalized' }, precision: 'exact' }
    })
    const atom = { ...gold, nativeSpans: [rectangle(0, 1)], requiredContext: [] }
    const evidence = Array.from({ length: 4096 }, (_, i) => rectangle(i / 4096, 1 / 4096))
    expect(() => matchGoldEvidence(atom, evidence)).toThrow('GOLD_COMPARISON_RESOURCE_LIMIT')
  })

  it('binds each datasetSourceKey to one physical original and includes required context anchors', async () => {
    const { canonicalGoldSourceBindings } = await api()
    const second = { ...gold, id: '00000000-0000-7000-8000-000000000002' }
    expect(canonicalGoldSourceBindings([gold, second])).toEqual([
      {
        datasetSourceKey: gold.datasetSourceKey,
        rootRef: root,
        originalHash: hash,
        nativeSpans: [anchor(0, 10), anchor(20, 30), anchor(40, 42)]
      }
    ])
    expect(() => canonicalGoldSourceBindings([gold, gold])).toThrow(/duplicate.*gold/i)
    expect(() =>
      canonicalGoldSourceBindings([
        gold,
        {
          ...second,
          rootRef: { ...root, entityId: 'other' },
          nativeSpans: [{ ...anchor(0, 10), rootRef: { ...root, entityId: 'other' } }],
          requiredContext: []
        }
      ])
    ).toThrow(/source key.*binding/i)
    expect(() =>
      canonicalGoldSourceBindings([
        gold,
        { ...second, originalHash: 'b'.repeat(64), nativeSpans: [{ ...anchor(0, 10), originalHash: 'b'.repeat(64) }], requiredContext: [] }
      ])
    ).toThrow(/source key.*binding/i)
  })

  it('rejects candidate chunk gold and legacy Q0 objects instead of inventing a human origin', async () => {
    const { canonicalGoldSourceBindings } = await api()
    expect(() => canonicalGoldSourceBindings([{ ...gold, chunkId: 'candidate' } as GoldAtom])).toThrow()
    expect(() =>
      canonicalGoldSourceBindings([{ id: 'q0', quote: '12 mm', locators: [], humanVerified: false } as unknown as GoldAtom])
    ).toThrow()
  })

  it('orders canonical source keys without environment-dependent locale collation', async () => {
    const { canonicalGoldSourceBindings } = await api()
    const first = { ...gold, datasetSourceKey: 'a' }
    const second = { ...gold, id: '00000000-0000-7000-8000-000000000002', datasetSourceKey: 'Z' }
    expect(canonicalGoldSourceBindings([first, second]).map((binding) => binding.datasetSourceKey)).toEqual(['Z', 'a'])
  })
})
