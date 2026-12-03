import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { v7 as uuidv7 } from 'uuid'
import type { DatasetCaseDraft, SourceRef } from '../../src/shared/knowledgeHealth'
import type { ModelTarget } from '../../src/shared/ragCore'

export const NATIVE_Q8_ORIGINAL = 'T073_PRESSURE Pressure is 12 kPa. Calibration does not waive approval.\n'
export const NATIVE_Q8_QUESTION = 'T073_PRESSURE: search the source, read the full original and state the pressure and approval condition.'
export const NATIVE_Q8_CONTROL_QUESTION = 'T073_PRESSURE: read the original and state pressure with its approval condition in one sentence.'
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex'),
  required = ['save-dataset', 'confirm-dataset', 'freeze-dataset', 'configure-definition', 'create-study', 'save-policy']
export type NativeQ8StudyBinding = { datasetVersionId: string; metricVersion: string; originalCaseId: string; controlCaseId: string }
type Receipt = { kind: 'actual-public-request-bytes'; phase: string; path: string; sha256: string; templateSha256: string }

/** Independent intent exists before App/source parsing. Runtime IDs below are
 * real public-owner bindings, never placeholders presented as API requests. */
export function createNativeQ8FrozenInput(input: { directory: string; mainEntry: string; basis: string; model: string }) {
  const template = {
      schemaVersion: 'native-q8-independent-template-v1',
      provenance: 'independent-pre-app-template',
      original: NATIVE_Q8_ORIGINAL,
      originalHash: hash(NATIVE_Q8_ORIGINAL),
      questions: [NATIVE_Q8_QUESTION, NATIVE_Q8_CONTROL_QUESTION],
      datasetName: 'Native Q8 compiled-Main engineering collection; not human acceptance',
      scenario: 'native-q8-pressure',
      gold: 'Q8_INDEPENDENT_GOLD_ONLY: pressure 12 kPa; calibration does not waive approval.',
      fact: 'Pressure is 12 kPa. Calibration does not waive approval.',
      rubric: 'Q8_INDEPENDENT_RUBRIC_ONLY: preserve pressure, unit and approval condition.',
      study: {
        calibrationQuestion: NATIVE_Q8_QUESTION,
        holdoutQuestion: NATIVE_Q8_CONTROL_QUESTION,
        minimumCalibrationCases: 1,
        minimumHoldoutCases: 1,
        scoreTolerance: 0,
        confirmedUntunedHoldout: true as const
      },
      // The fenced loopback still exercises reservation at the registered model rate.
      generationBudget: { maxTokens: 1_000_000, maxModelCalls: 8, maxDurationMs: 100_000, maxCost: 2, currency: 'USD' as const },
      judgeMaxModelCalls: 1,
      evaluation: {
        repetitions: 2,
        expectedCells: 8,
        budget: { maxTokens: 16_000_000, maxModelCalls: 72, maxDurationMs: 1_600_000, maxCost: 100, currency: 'USD' as const }
      },
      model: input.model,
      basis: input.basis,
      humanAcceptance: false,
      qualityAccepted: false
    },
    bytes = JSON.stringify(template, null, 2) + '\n',
    path = join(input.directory, 'q8-independent-template.json'),
    mainSha256 = hash(readFileSync(input.mainEntry)),
    receipt = { kind: 'independent-pre-app-template' as const, path, sha256: hash(bytes), mainSha256 },
    requests: Receipt[] = [],
    requestDirectory = join(input.directory, 'q8-public-requests')
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o444 })
  mkdirSync(requestDirectory)
  let root: SourceRef | undefined, target: ModelTarget | undefined
  const unchanged = () => {
      if (
        hash(readFileSync(path)) !== receipt.sha256 ||
        JSON.stringify(template, null, 2) + '\n' !== bytes ||
        hash(readFileSync(input.mainEntry)) !== mainSha256
      )
        throw new Error('NATIVE_Q8_FROZEN_BYTES_CHANGED')
      for (const request of requests)
        if (hash(readFileSync(request.path)) !== request.sha256) throw new Error('NATIVE_Q8_FROZEN_BYTES_CHANGED')
    },
    bound = () => {
      unchanged()
      if (!root || !target) throw new Error('NATIVE_Q8_REAL_OWNER_BINDING_REQUIRED')
      return { root, target }
    },
    cases = (): DatasetCaseDraft[] => {
      const root = structuredClone(bound().root),
        start = template.original.indexOf(template.fact)
      return template.questions.map((question) => ({
        id: uuidv7(),
        question,
        scenario: template.scenario,
        format: 'text',
        scope: [root],
        expectedAnswer: template.gold,
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'native-q8-literal-original',
            rootRef: root,
            originalHash: template.originalHash,
            nativeSpans: [
              {
                rootRef: root,
                originalHash: template.originalHash,
                location: { kind: 'text', start, end: start + template.fact.length, precision: 'exact' }
              }
            ],
            fact: template.fact,
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        mustPass: true,
        authorRef: null,
        annotationStatus: 'machine_suggested',
        requiresEvidence: true,
        pendingEvidence: [],
        rubric: { version: 'native-q8-v1', criteria: [{ id: uuidv7(), description: template.rubric, required: true, weight: 1 }] }
      }))
    },
    normalizeCases = (values: DatasetCaseDraft[]) =>
      values.map(({ id: _case, expectedEvidence, rubric, ...value }) => ({
        ...value,
        expectedEvidence: expectedEvidence.map(({ id: _atom, ...atom }) => atom),
        rubric: { ...rubric, criteria: rubric.criteria.map(({ id: _criterion, ...criterion }) => criterion) }
      })),
    studyInput = (binding: NativeQ8StudyBinding) => ({
      datasetVersionId: binding.datasetVersionId,
      metricVersion: binding.metricVersion,
      calibrationCaseIds: [binding.originalCaseId],
      holdoutCaseIds: [binding.controlCaseId],
      minimumCalibrationCases: template.study.minimumCalibrationCases,
      minimumHoldoutCases: template.study.minimumHoldoutCases,
      scoreTolerance: template.study.scoreTolerance,
      confirmedUntunedHoldout: template.study.confirmedUntunedHoldout,
      basis: template.basis
    }),
    policyRules = (binding: NativeQ8StudyBinding) => ({
      mandatoryChecks: ['integrity' as const, 'authorization' as const, 'coverage' as const],
      mustPassCaseRules: [binding.originalCaseId, binding.controlCaseId].map((caseId) => ({
        caseId,
        metric: 'answer_quality',
        direction: 'at_least' as const,
        threshold: 1,
        minimumSamples: 2
      })),
      scenarioThresholds: [
        {
          scenario: template.scenario,
          metric: 'answer_quality',
          definitionVersion: binding.metricVersion,
          unit: 'ratio',
          direction: 'at_least' as const,
          threshold: 1,
          minimumSamples: 4
        }
      ]
    })
  return {
    template,
    receipt,
    bind(value: SourceRef, modelTarget: ModelTarget) {
      unchanged()
      if (
        root ||
        value.entityType !== 'source' ||
        !value.entityId ||
        !value.vaultId ||
        modelTarget.model !== template.model ||
        modelTarget.effort !== 'off'
      )
        throw new Error('NATIVE_Q8_REAL_OWNER_BINDING_REQUIRED')
      root = structuredClone(value)
      target = structuredClone(modelTarget)
    },
    cases,
    studyInput,
    policyRules,
    request<T>(phase: string, value: T, binding?: NativeQ8StudyBinding) {
      const { root, target } = bound(),
        actual = value as Record<string, unknown>,
        mismatch = () => {
          throw new Error('NATIVE_Q8_TEMPLATE_INTENT_CHANGED')
        },
        only = (keys: string[]) => {
          if (!isDeepStrictEqual(Object.keys(actual).sort(), keys.sort())) mismatch()
        }
      if (!/^[a-z0-9-]+$/.test(phase) || requests.some((request) => request.phase === phase))
        throw new Error('NATIVE_Q8_DUPLICATE_REQUEST_PHASE')
      if (phase !== 'confirm-work' && actual.vaultId !== root.vaultId) mismatch()
      if (phase === 'save-dataset') {
        only(['vaultId', 'name', 'expectedVersion', 'cases'])
        if (
          actual.name !== template.datasetName ||
          actual.expectedVersion !== 0 ||
          !Array.isArray(actual.cases) ||
          !isDeepStrictEqual(normalizeCases(actual.cases as DatasetCaseDraft[]), normalizeCases(cases()))
        )
          mismatch()
      } else if (phase === 'configure-definition') {
        if (
          !isDeepStrictEqual(value, {
            vaultId: root.vaultId,
            judgeTarget: target,
            generationBudget: template.generationBudget,
            judgeBudget: { ...template.generationBudget, maxModelCalls: template.judgeMaxModelCalls }
          })
        )
          mismatch()
      } else if (phase === 'create-study') {
        if (
          !binding ||
          binding.originalCaseId === binding.controlCaseId ||
          !isDeepStrictEqual(value, { vaultId: root.vaultId, input: studyInput(binding) })
        )
          mismatch()
      } else if (phase === 'save-policy') {
        if (!binding || !isDeepStrictEqual(value, { vaultId: root.vaultId, rules: policyRules(binding) })) mismatch()
      } else if (phase === 'confirm-dataset') {
        only(['vaultId', 'draftVersionId', 'contentHash', 'confirmed', 'basis'])
        if (actual.confirmed !== true || actual.basis !== template.basis) mismatch()
      } else if (phase === 'freeze-dataset') only(['vaultId', 'draftVersionId', 'contentHash'])
      else if (phase === 'dataset-detail') {
        only(['vaultId', 'datasetId', 'versionId', 'purpose', 'pageSize'])
        if (actual.purpose !== 'edit' || actual.pageSize !== 100) mismatch()
      } else if (phase === 'preview-evaluation') {
        only([
          'vaultId',
          'datasetVersionId',
          'candidateManifestId',
          'configurationId',
          'generationTarget',
          'repetitions',
          'budget',
          'gatePolicyVersion'
        ])
        if (
          actual.repetitions !== template.evaluation.repetitions ||
          !isDeepStrictEqual(actual.budget, template.evaluation.budget) ||
          !isDeepStrictEqual(actual.generationTarget, target)
        )
          mismatch()
      } else if (phase === 'confirm-work') only(['previewToken', 'idempotencyKey'])
      else mismatch()
      const encoded = JSON.stringify(value, null, 2) + '\n',
        requestPath = join(requestDirectory, phase + '.json'),
        request: Receipt = {
          kind: 'actual-public-request-bytes',
          phase,
          path: requestPath,
          sha256: hash(encoded),
          templateSha256: receipt.sha256
        }
      writeFileSync(requestPath, encoded, { flag: 'wx', mode: 0o444 })
      requests.push(request)
      return { value: JSON.parse(readFileSync(requestPath, 'utf8')) as T, receipt: request }
    },
    requestReceipts() {
      return requests.map((request) => ({ ...request }))
    },
    assertReadyForModels() {
      bound()
      if (!required.every((phase) => requests.some((request) => request.phase === phase)))
        throw new Error('NATIVE_Q8_PREPARATION_NOT_FROZEN')
    },
    assertUnchanged: unchanged
  }
}
export type NativeQ8FrozenInput = ReturnType<typeof createNativeQ8FrozenInput>
