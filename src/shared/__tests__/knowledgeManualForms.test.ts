import { expect, it } from 'vitest'
import { ManualFormSnapshotSchema, manualFormStorageKey } from '../knowledgeManualForms'

const id = '00000000-0000-7000-8000-000000000001',
  second = '00000000-0000-7000-8000-000000000002'
it('retains incomplete manual form text and uses stable judge key remapping without carrying UI authority', () => {
  const draft = {
    bucket: 'judgeStudyDrafts',
    key: { remap: 'gateOwner', parts: [id, 'metric-v1'] },
    selector: { kind: 'judgeStudy', vaultId: 'vault', datasetVersionId: id, metricVersion: 'metric-v1' },
    data: {
      groups: { [second]: '' },
      minimumCalibrationCases: '',
      minimumHoldoutCases: '-',
      scoreTolerance: '.',
      basis: '未完成',
      confirmed: false,
      retained: true
    }
  }
  expect(ManualFormSnapshotSchema.parse(draft)).toEqual(draft)
  expect(manualFormStorageKey(ManualFormSnapshotSchema.parse(draft))).not.toContain('authorityGeneration')
  expect(ManualFormSnapshotSchema.safeParse({ ...draft, owner: 'old-generation' }).success).toBe(false)
  expect(ManualFormSnapshotSchema.safeParse({ ...draft, key: { remap: 'gateOwner', parts: [second, 'metric-v1'] } }).success).toBe(false)
})
it('binds an attribution draft to the exact stable result and preserves its original expected version', () => {
  const draft = {
    bucket: 'evaluationAttributionDrafts',
    key: JSON.stringify(['vault', id, second]),
    selector: { kind: 'evaluationAttribution', vaultId: 'vault', evalRunId: id, resultId: second, expectedVersion: 3 },
    data: { evalRunId: id, resultId: second, category: '', note: '未完成', expectedVersion: 3, retained: false }
  }
  expect(ManualFormSnapshotSchema.parse(draft)).toEqual(draft)
  expect(ManualFormSnapshotSchema.safeParse({ ...draft, data: { ...draft.data, expectedVersion: 4 } }).success).toBe(false)
  expect(ManualFormSnapshotSchema.safeParse({ ...draft, key: 'another-result' }).success).toBe(false)
})

it('retains independent listening text as a source-bound draft without any confirmation identity or checked flag', () => {
  const ref = { vaultId: 'vault', entityType: 'source', entityId: 'audio' },
    originalHash = 'a'.repeat(64),
    draft = {
      bucket: 'independentMediaReferenceDrafts',
      key: JSON.stringify(['vault', 'source', 'audio', originalHash]),
      selector: { kind: 'independentMediaReference', vaultId: 'vault', ref, originalHash, referenceId: id },
      data: { originalHash, referenceId: id, transcript: 'Unfinished independently entered text', basis: '', retained: true }
    }
  expect(ManualFormSnapshotSchema.parse(draft)).toEqual(draft)
  for (const field of ['confirmedIndependentListening', 'pendingSubmission', 'authorRef', 'confirmedAt', 'transcriptHash'])
    expect(ManualFormSnapshotSchema.safeParse({ ...draft, data: { ...draft.data, [field]: true } }).success, field).toBe(false)
  expect(ManualFormSnapshotSchema.safeParse({ ...draft, data: { ...draft.data, originalHash: 'b'.repeat(64) } }).success).toBe(false)
  expect(ManualFormSnapshotSchema.safeParse({ ...draft, selector: { ...draft.selector, ref: { ...ref, vaultId: 'other' } } }).success).toBe(
    false
  )
})
