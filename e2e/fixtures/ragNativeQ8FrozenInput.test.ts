import { afterEach, beforeEach, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { createNativeQ8FrozenInput, NATIVE_Q8_ORIGINAL } from './knowledgeHealthIssueResolutionFrozenInput'

let directory: string, mainEntry: string
const basis = 'controlled engineering comparison, not human acceptance',
  root = { vaultId: uuidv7(), entityType: 'source' as const, entityId: uuidv7() },
  target = { providerId: uuidv7(), model: 'controlled-model', effort: 'off' as const }
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'q8-frozen-input-'))
  mainEntry = join(directory, 'compiled-main.js')
  writeFileSync(mainEntry, 'owned compiler output unit fixture')
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
const frozen = () => createNativeQ8FrozenInput({ directory, mainEntry, basis, model: target.model })

it('freezes the literal and independent intent before runtime IDs exist and distinguishes it from a public request', () => {
  const value = frozen(),
    raw = readFileSync(value.receipt.path, 'utf8')
  expect(Buffer.byteLength(value.template.original)).toBe(71)
  expect(value.template.original).toBe(NATIVE_Q8_ORIGINAL)
  expect(value.receipt.kind).toBe('independent-pre-app-template')
  expect(raw).not.toContain(root.entityId)
  value.bind(root, target)
  const request = value.request('save-dataset', {
    vaultId: root.vaultId,
    name: value.template.datasetName,
    expectedVersion: 0,
    cases: value.cases()
  })
  expect(request.receipt.kind).toBe('actual-public-request-bytes')
  expect(JSON.parse(readFileSync(request.receipt.path, 'utf8'))).toEqual(request.value)
  expect(request.value.cases.every((item) => item.scope?.length === 1 && item.scope[0].entityId === root.entityId)).toBe(true)
})

it.each(['fact', 'rubric', 'question', 'scope', 'nested-root', 'native-span', 'original-hash'] as const)(
  'rejects a %s drift before freezing an actual cases request',
  (mutation) => {
    const value = frozen()
    value.bind(root, target)
    const cases = value.cases()
    if (mutation === 'fact') cases[0].expectedEvidence[0].fact = 'unreviewed replacement'
    if (mutation === 'rubric') cases[0].rubric.criteria[0].description = 'accept any answer'
    if (mutation === 'question') cases[0].question = 'different question'
    if (mutation === 'scope') cases[0].scope = [{ ...root, entityId: uuidv7() }]
    if (mutation === 'nested-root') cases[0].scope![0].entityId = uuidv7()
    if (mutation === 'native-span') cases[0].expectedEvidence[0].nativeSpans[0].rootRef.entityId = uuidv7()
    if (mutation === 'original-hash') cases[0].expectedEvidence[0].originalHash = '0'.repeat(64)
    expect(() =>
      value.request('save-dataset', { vaultId: root.vaultId, name: value.template.datasetName, expectedVersion: 0, cases })
    ).toThrow('NATIVE_Q8_TEMPLATE_INTENT_CHANGED')
    expect(value.requestReceipts()).toHaveLength(0)
  }
)

it('freezes the real study binding without allowing the holdout/calibration roles to be swapped', () => {
  const value = frozen()
  value.bind(root, target)
  const binding = { datasetVersionId: uuidv7(), metricVersion: 'actual-main-metric', originalCaseId: uuidv7(), controlCaseId: uuidv7() },
    study = value.studyInput(binding)
  expect(() =>
    value.request(
      'create-study',
      { vaultId: root.vaultId, input: { ...study, calibrationCaseIds: study.holdoutCaseIds, holdoutCaseIds: study.calibrationCaseIds } },
      binding
    )
  ).toThrow('NATIVE_Q8_TEMPLATE_INTENT_CHANGED')
  const actual = value.request('create-study', { vaultId: root.vaultId, input: study }, binding)
  expect(actual.value.input).toMatchObject({
    datasetVersionId: binding.datasetVersionId,
    metricVersion: binding.metricVersion,
    confirmedUntunedHoldout: true
  })
  expect(actual.value.input.holdoutCaseIds).toEqual([binding.controlCaseId])
})

it('refuses any model phase until all enrollment requests are frozen, and rejects changed bytes afterwards', () => {
  const value = frozen()
  value.bind(root, target)
  expect(() => value.assertReadyForModels()).toThrow('NATIVE_Q8_PREPARATION_NOT_FROZEN')
  chmodSync(value.receipt.path, 0o600)
  writeFileSync(value.receipt.path, 'changed template')
  expect(() => value.cases()).toThrow('NATIVE_Q8_FROZEN_BYTES_CHANGED')
})

it('allows the model phase only after all actual enrollment inputs exist and remain byte-exact', () => {
  const value = frozen()
  value.bind(root, target)
  const binding = { datasetVersionId: uuidv7(), metricVersion: 'actual-metric', originalCaseId: uuidv7(), controlCaseId: uuidv7() }
  value.request('save-dataset', { vaultId: root.vaultId, name: value.template.datasetName, expectedVersion: 0, cases: value.cases() })
  value.request('confirm-dataset', {
    vaultId: root.vaultId,
    draftVersionId: binding.datasetVersionId,
    contentHash: 'a'.repeat(64),
    confirmed: true,
    basis
  })
  value.request('freeze-dataset', { vaultId: root.vaultId, draftVersionId: binding.datasetVersionId, contentHash: 'a'.repeat(64) })
  value.request('configure-definition', {
    vaultId: root.vaultId,
    judgeTarget: target,
    generationBudget: value.template.generationBudget,
    judgeBudget: { ...value.template.generationBudget, maxModelCalls: 1 }
  })
  value.request('create-study', { vaultId: root.vaultId, input: value.studyInput(binding) }, binding)
  const last = value.request('save-policy', { vaultId: root.vaultId, rules: value.policyRules(binding) }, binding)
  expect(() => value.assertReadyForModels()).not.toThrow()
  chmodSync(last.receipt.path, 0o600)
  writeFileSync(last.receipt.path, '{}')
  expect(() => value.assertReadyForModels()).toThrow('NATIVE_Q8_FROZEN_BYTES_CHANGED')
})
