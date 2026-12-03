import { expect, it } from 'vitest'
import { scoreBaselineCitations, type BaselineCitation } from './ragBaselineCitations'

const originalHash = 'a'.repeat(64)
const bindings = {
  csv: { id: 'imported-csv', type: 'source' as const, originalHash }
}
const atom = { source: 'csv', fragments: ['XJ-201', '3'], anchor: { kind: 'sheet' as const, row: 203 } }

function citation(n: number, text = 'Equipment: XJ-201 | Quantity: 3', row = 203): BaselineCitation {
  return {
    citation: { n, parentId: 'imported-csv', parentType: 'source' },
    snapshot: {
      sendCertification: 'formal_send_members',
      sentText: text,
      selected: {
        nativeRefs: [
          {
            rootRef: { vaultId: 'fixture', entityType: 'source', entityId: 'imported-csv' },
            sourceSnapshotHash: originalHash,
            location: {
              kind: 'sheet',
              sheetId: 'csv',
              sheetName: 'CSV',
              region: 'A' + row,
              rowStart: row,
              rowEnd: row,
              precision: 'exact',
              validationStatus: 'verified',
              revisionId: 'fixture-revision'
            }
          }
        ]
      }
    }
  }
}

it('counts only emitted markers outside code fences, including numbers with no persisted citation', () => {
  const answer = 'The quantity is 3 [2]. Check [2]. Missing link [4].\n\n```ts\nconst positions = [3]\n```'
  const score = scoreBaselineCitations(answer, [citation(1), citation(2), citation(3)], [atom], bindings)

  expect(score.markers).toEqual([
    { number: 2, state: 'gold', matchedAtoms: [0] },
    { number: 4, state: 'unverified', matchedAtoms: [] }
  ])
  expect(score).toMatchObject({ expectedAtoms: 1, coveredAtoms: 1 })
  expect(scoreBaselineCitations('The quantity is 3.', [citation(2)], [atom], bindings)).toEqual({
    expectedAtoms: 1,
    coveredAtoms: 0,
    markers: []
  })
})

it('requires the exact sent quantity and the independent original row', () => {
  const wrongQuantity = citation(1, 'Equipment: XJ-201 | Quantity: 13')
  const wrongRow = citation(2, undefined, 202)
  const differentOriginal = citation(3)
  differentOriginal.snapshot!.selected!.nativeRefs[0].sourceSnapshotHash = 'b'.repeat(64)
  const receiptOnly = citation(4)
  receiptOnly.snapshot!.sendCertification = 'message_receipt_only'

  expect(
    scoreBaselineCitations(
      'The quantity is 3 [1] [2] [3] [4].',
      [wrongQuantity, wrongRow, differentOriginal, receiptOnly],
      [atom],
      bindings
    )
  ).toEqual({
    expectedAtoms: 1,
    coveredAtoms: 0,
    markers: [
      { number: 1, state: 'incorrect', matchedAtoms: [] },
      { number: 2, state: 'incorrect', matchedAtoms: [] },
      { number: 3, state: 'incorrect', matchedAtoms: [] },
      { number: 4, state: 'unverified', matchedAtoms: [] }
    ]
  })
})
