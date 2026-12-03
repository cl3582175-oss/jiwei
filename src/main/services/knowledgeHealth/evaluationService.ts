import { WorkRequestSchema, type HealthInput, healthInputs, DatasetCaseDraftSchema } from '@shared/knowledgeHealthSchemas'
import type Database from 'better-sqlite3'
import type { JobHandle, DatasetCaseDraft, DatasetImportPreview, HealthOutputs } from '@shared/knowledgeHealth'
import { healthContext, healthOperation } from './healthContext'
import { readCurrentUserId, userId } from '../device'
import { previewReexecution, confirmReexecution, readReexecutionJob } from './workService'
import {
  readEvaluationDetail,
  readEvaluationJob,
  previewEvaluationWork,
  confirmEvaluationWork,
  isExistingScoringConfirmationPreview
} from './evaluation'
import {
  restoreEvaluationDefinitions,
  listEvaluationDefinitions as listDefinitions,
  configureEvaluationDefinition as configureDefinition,
  previewConfiguredEvaluationWork,
  previewRetrievalEvaluationWork
} from './evaluationDefinitions'
import { previewStrategyReprocess, confirmStrategyReprocess, readStrategyReprocessJob } from './strategyWork'
import { previewCheckWork, confirmCheckWork, readCheckWorkStatus } from './checkWork'
import { HEALTH_CHECK_KIND } from './checks'
import { activeHealthRegistryId, registeredDomain } from './vaultReader'
import { reviewEvaluationAttribution } from './attribution'
import { notifyHealthCommit } from './notifications'
import { dialog, type BrowserWindow } from 'electron'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { Sha256Schema } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import {
  listDatasetVersions,
  readDatasetDetail,
  saveDatasetDraft,
  confirmDatasetDraft,
  freezeDatasetVersion,
  cloneDatasetVersion
} from './datasets'
import { datasetCollectionHash } from './datasetEncoding'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { readEvaluationBreakdown as breakdown, readEvaluationCost as cost } from './evaluationAnalysis'
import * as calibration from './judgeCalibration'
import { QualityGates } from './gates'
import { PublicationOwner } from './publication'
import { readGateContext } from './gateContext'

function currentWork() {
  const { connection, vaultId } = healthContext()
  return { opened: { connection, vaultId }, actor: userId() }
}

type ConfirmationFlight = { previewToken: string; promise: Promise<JobHandle> }

const confirmationFlights = new WeakMap<Database.Database, Map<string, ConfirmationFlight>>()

/** Absence is meaningful only after this unique Main owner has settled. A
 * committed receipt, consumed preview, queued job, competing request or lost
 * connection keeps the outcome unknown and preserves the caller's nonce. */
function confirmationNotApplied(
  opened: ReturnType<typeof currentWork>['opened'],
  actor: string,
  input: HealthInput<'confirmWork'>,
  flights: Map<string, ConfirmationFlight>,
  key: string,
  owner: ConfirmationFlight
) {
  try {
    const current = healthContext(),
      db = opened.connection
    if (
      current.connection !== db ||
      current.vaultId !== opened.vaultId ||
      readCurrentUserId() !== actor ||
      !db.open ||
      db.inTransaction ||
      flights.get(key) !== owner ||
      [...flights.values()].some((value) => value !== owner && value.previewToken === input.previewToken)
    )
      return false
    if (
      db
        .prepare(`SELECT 1 FROM knowledge_work_confirmations WHERE (actor=? AND idempotency_key=?) OR preview_id=? LIMIT 1`)
        .get(actor, input.idempotencyKey, input.previewToken)
    )
      return false
    const preview = db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(input.previewToken) as
      { consumed_at: number | null } | undefined
    if (!preview || preview.consumed_at !== null) return false
    return !db
      .prepare(
        `SELECT 1 FROM jobs WHERE kind='knowledge.evaluate' AND
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.previewId') END=? LIMIT 1`
      )
      .get(input.previewToken)
  } catch {
    return false
  }
}

/** Domain owners keep exact internal causes. Only fixed public codes cross IPC. */
export async function workResult<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    if (
      [
        'MODEL_BUDGET_UNKNOWN',
        'EVALUATION_MODEL_BUDGET_UNPROVEN',
        'EVALUATION_RETRIEVAL_BUDGET_UNPROVEN',
        'EVALUATION_JUDGE_UNCONFIGURED'
      ].includes(code)
    )
      throw new Error('BUDGET_UNVERIFIABLE', { cause })
    if (['MODEL_BUDGET_EXCEEDED', 'EVALUATION_BUDGET_EXCEEDED'].includes(code)) throw new Error('RESOURCE_LIMIT', { cause })
    if (['EVALUATION_SCORER_UNCONFIGURED', 'EVALUATION_MODE_UNCONFIGURED'].includes(code)) throw new Error('UNSUPPORTED', { cause })
    if (code === 'EVALUATION_GATE_UNCONFIGURED') throw new Error('INVALID_INPUT', { cause })
    if (code === 'EVALUATION_NO_UNSCORED_EXECUTIONS') throw new Error('INVALID_INPUT', { cause })
    if (['EVALUATION_PREVIEW_STALE', 'EVALUATION_PREVIEW_EXPIRED'].includes(code)) throw new Error('STALE_PREVIEW', { cause })
    if (code === 'EVALUATION_EXISTING_EXECUTIONS_UNAVAILABLE') throw new Error('STALE_INPUT', { cause })
    if (code === 'EVALUATION_SOURCE_UNAUTHORIZED') throw new Error('RESTRICTED', { cause })
    if (
      [
        'MODEL_TARGET_REQUIRED',
        'MODEL_TARGET_CONFLICT',
        'MODEL_PROFILE_CONFLICT',
        'EMBEDDING_PROFILE_CONFLICT',
        'MODEL_EFFORT_CONFLICT'
      ].includes(code)
    )
      throw new Error('INVALID_INPUT', { cause })
    if (['MODEL_TARGET_UNAUTHORIZED', 'MODEL_CREDENTIAL_UNAVAILABLE', 'QUERY_GENERATION_RESTRICTED'].includes(code))
      throw new Error('RESTRICTED', { cause })
    if (/^(?:ORIGINAL_|MANIFEST_SELECTION_)/.test(code)) throw new Error('STALE_INPUT', { cause })
    if (/^[A-Z0-9_]+(?:_CHANGED|_CONFLICT)$/.test(code)) throw new Error('STALE_PREVIEW', { cause })
    if (
      /^(?:STRATEGY_.*_(?:UNAVAILABLE|UNCONFIGURED|REQUIRED)|RECIPE_UNCONFIGURED|EMBEDDING_.*|LOCAL_EMBEDDING_.*|DOCUMENT_RUNTIME_.*)$/.test(
        code
      )
    )
      throw new Error('UNSUPPORTED', { cause })
    throw cause
  }
}

export function previewWork(raw: HealthInput<'previewWork'>) {
  return healthOperation('previewWork', raw, (input) => {
    const request = WorkRequestSchema.parse(input)
    const { opened, actor } = currentWork()
    if (request.type === 'check_ai') return workResult(() => previewCheckWork(opened, actor, request))
    if (request.type === 'evaluate') {
      restoreEvaluationDefinitions(opened)
      return workResult(() => previewEvaluationWork(opened, actor, request))
    }
    if (request.type === 'reprocess') return workResult(() => previewStrategyReprocess(opened, actor, request))
    if (request.type !== 'reexecute') throw new Error('UNSUPPORTED')
    return workResult(() => previewReexecution(opened, actor, request))
  })
}

export function confirmWork(raw: HealthInput<'confirmWork'>) {
  return healthOperation('confirmWork', raw, (input) => {
    const { opened, actor } = currentWork()
    let flights = confirmationFlights.get(opened.connection)
    if (!flights) {
      flights = new Map()
      confirmationFlights.set(opened.connection, flights)
    }
    const key = JSON.stringify([actor, input.idempotencyKey]),
      existing = flights.get(key)
    if (existing) {
      if (existing.previewToken !== input.previewToken) throw new Error('STALE_PREVIEW')
      return existing.promise
    }
    if ([...flights.values()].some((value) => value.previewToken === input.previewToken)) throw new Error('STALE_PREVIEW')
    const active = flights,
      promise: Promise<JobHandle> = Promise.resolve()
        .then(async () => {
          const scoringOnly = isExistingScoringConfirmationPreview(opened, actor, input.previewToken)
          try {
            const preview = opened.connection.prepare('SELECT action FROM change_previews WHERE id=?').get(input.previewToken) as
              { action: string } | undefined
            if (preview?.action === 'check_ai') return await workResult(() => confirmCheckWork(opened, actor, input))
            if (preview?.action === 'evaluate') {
              restoreEvaluationDefinitions(opened)
              return await workResult(() => confirmEvaluationWork(opened, actor, input))
            }
            if (preview?.action === 'reprocess') return await workResult(() => confirmStrategyReprocess(opened, actor, input))
            return await workResult(() => confirmReexecution(opened, actor, input))
          } catch (cause) {
            if (scoringOnly && confirmationNotApplied(opened, actor, input, active, key, owner))
              throw new Error('CONFIRMATION_NOT_APPLIED', { cause })
            throw cause
          }
        })
        .finally(() => {
          if (active.get(key) === owner) active.delete(key)
        })
    const owner: ConfirmationFlight = { previewToken: input.previewToken, promise }
    active.set(key, owner)
    return promise
  })
}

export function workStatus(raw: HealthInput<'workStatus'>) {
  return healthOperation('workStatus', raw, (input) => {
    const { opened, actor } = currentWork()
    if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    const job = opened.connection.prepare('SELECT kind FROM jobs WHERE id=?').get(input.jobId) as { kind: string } | undefined
    if (job?.kind === HEALTH_CHECK_KIND) return workResult(() => readCheckWorkStatus(opened, actor, { jobId: input.jobId }))
    if (job?.kind === 'knowledge.evaluate') {
      restoreEvaluationDefinitions(opened)
      return workResult(() => readEvaluationJob(opened, actor, { jobId: input.jobId }))
    }
    if (job?.kind === 'knowledge.reprocess') return workResult(() => readStrategyReprocessJob(opened, actor, { jobId: input.jobId }))
    return workResult(() => readReexecutionJob(opened, actor, { jobId: input.jobId }))
  })
}

export function evaluationDetail(raw: HealthInput<'evaluationDetail'>) {
  return healthOperation('evaluationDetail', raw, (input) => {
    if (input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain('evaluationDetail', input, actor)
    }
    const { opened, actor } = currentWork()
    if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    restoreEvaluationDefinitions(opened)
    return workResult(() => readEvaluationDetail(opened, actor, input))
  })
}

export function reviewAttribution(raw: HealthInput<'reviewAttribution'>) {
  return healthOperation('reviewAttribution', raw, async (input) => {
    const { vaultId, ...body } = healthInputs.reviewAttribution.parse(input),
      owner = healthContext()
    if (owner.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    const result = await workResult(() => reviewEvaluationAttribution({ connection: owner.connection, vaultId }, userId(), body))
    const current = healthContext()
    if (current.connection !== owner.connection || current.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    try {
      notifyHealthCommit('evaluation', vaultId, [result.resultId])
    } catch {
      // A notification cannot turn the independent committed version into a
      // failed write. The immutable machine result is never changed here.
    }
    return result
  })
}

function activeOwner(vaultId: string) {
  const initial = healthContext()
  if (initial.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  const current = () => {
    const active = healthContext()
    if (active.connection !== initial.connection || active.vaultId !== initial.vaultId) throw new Error('WRONG_VAULT')
  }
  return {
    get connection() {
      current()
      return initial.connection
    },
    get vaultId() {
      current()
      return initial.vaultId
    }
  }
}

function mapped(error: unknown): never {
  if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error('INVALID_INPUT')
  const code = error instanceof Error ? error.message : 'INTERNAL'
  if (/GOLD_PERMISSION/.test(code)) throw new Error('PERMISSION_CHANGED')
  if (/GOLD_SOURCE_RESTRICTED|UNTRUSTED_VAULT/.test(code)) throw new Error('RESTRICTED')
  if (/GOLD_RESOURCE|GOLD_COMPARISON_RESOURCE/.test(code)) throw new Error('RESOURCE_LIMIT')
  if (/GOLD_ORIGINAL|SOURCE_INTEGRITY|STALE_INPUT/.test(code)) throw new Error('STALE_INPUT')
  if (/GOLD_/.test(code)) throw new Error('INVALID_INPUT')
  throw error
}

function datasetOperation<
  K extends 'listDatasets' | 'datasetDetail' | 'saveDataset' | 'confirmDataset' | 'freezeDataset' | 'cloneDataset' | 'importDataset'
>(
  name: K,
  raw: HealthInput<K>,
  run: (opened: ReturnType<typeof activeOwner>, input: HealthInput<K>) => Promise<HealthOutputs[K]> | HealthOutputs[K]
) {
  return healthOperation(name, raw, async (input) => {
    try {
      return await run(activeOwner((input as { vaultId: string }).vaultId), input)
    } catch (error) {
      return mapped(error)
    }
  })
}

export function listDatasets(raw: HealthInput<'listDatasets'>) {
  return datasetOperation('listDatasets', raw, (opened, input) => listDatasetVersions(opened, input))
}

export function datasetDetail(raw: HealthInput<'datasetDetail'>) {
  return datasetOperation('datasetDetail', raw, (opened, input) => readDatasetDetail(opened, input))
}

function notifyCommittedDataset(vaultId: string, datasetId: string): void {
  try {
    notifyHealthCommit('draft', vaultId, [datasetId])
  } catch {
    // A closed window cannot turn the already committed version into a failed
    // write. The returned version lets the current editor refresh directly.
  }
}

export function saveDataset(raw: HealthInput<'saveDataset'>) {
  return datasetOperation('saveDataset', raw, async (opened, input) => {
    const result = await saveDatasetDraft(opened, userId(), input)
    notifyCommittedDataset(opened.vaultId, result.datasetId)
    return result
  })
}

export function confirmDataset(raw: HealthInput<'confirmDataset'>) {
  return datasetOperation('confirmDataset', raw, async (opened, input) => {
    const result = await confirmDatasetDraft(opened, userId(), input)
    notifyCommittedDataset(opened.vaultId, result.datasetId)
    return result
  })
}

export function freezeDataset(raw: HealthInput<'freezeDataset'>) {
  return datasetOperation('freezeDataset', raw, async (opened, input) => {
    const result = await freezeDatasetVersion(opened, input)
    notifyCommittedDataset(opened.vaultId, result.datasetId)
    return result
  })
}

export function cloneDataset(raw: HealthInput<'cloneDataset'>) {
  return datasetOperation('cloneDataset', raw, async (opened, input) => {
    const result = await cloneDatasetVersion(opened, userId(), input)
    notifyCommittedDataset(opened.vaultId, result.datasetId)
    return result
  })
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)])
    )
  return value
}

function pending(value: unknown): DatasetCaseDraft {
  const parsed = DatasetCaseDraftSchema.parse(value)
  return {
    ...parsed,
    annotationStatus: 'machine_suggested',
    authorRef: null,
    expectedEvidence: parsed.expectedEvidence.map((atom) => ({ ...atom, humanOrigin: null }))
  }
}

const q0Source = z.object({ id: z.string().min(1), sha256: Sha256Schema }).passthrough()

const q0Atom = z
  .object({ id: z.string().min(1), quote: z.string().min(1), sourceIds: z.array(z.string()), locators: z.array(z.unknown()) })
  .passthrough()

const q0Payload = z
  .object({
    schemaVersion: z.literal(1),
    version: z.string(),
    sources: z.array(q0Source),
    questions: z.array(
      z
        .object({
          id: z.string(),
          q: z.string().min(1).max(8000),
          prev: z.string().optional(),
          category: z.string(),
          scopeSourceIds: z.array(z.string()),
          goldAtoms: z.array(q0Atom)
        })
        .passthrough()
    )
  })
  .passthrough()

export function importDataset(raw: HealthInput<'importDataset'>, window: BrowserWindow | null = null) {
  return datasetOperation('importDataset', raw, async (opened, input): Promise<DatasetImportPreview> => {
    const options = {
      title: 'Import evaluation dataset / 导入评测题集',
      properties: ['openFile' as const],
      filters: [{ name: input.format.toUpperCase(), extensions: [input.format] }]
    }
    const selected = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (selected.canceled || !selected.filePaths.length) return { state: 'canceled' }
    // Reading the captured getter proves that the active vault did not change
    // while the real native selection dialog was open.
    const db = opened.connection
    const file = await open(selected.filePaths[0], 'r')
    let body: string
    try {
      const before = await file.stat({ bigint: true })
      if (!before.isFile() || before.size > 16n * 1024n * 1024n) throw new Error('RESOURCE_LIMIT')
      const buffer = Buffer.alloc(Number(before.size))
      let offset = 0
      while (offset < buffer.length) {
        const read = await file.read(buffer, offset, buffer.length - offset, offset)
        if (!read.bytesRead) throw new Error('STALE_INPUT')
        offset += read.bytesRead
      }
      const after = await file.stat({ bigint: true })
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      )
        throw new Error('STALE_INPUT')
      body = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } finally {
      await file.close()
    }
    if (opened.connection !== db) throw new Error('WRONG_VAULT')
    let name = basename(selected.filePaths[0]),
      cases: DatasetCaseDraft[]
    const issues: Extract<DatasetImportPreview, { state: 'preview' }>['issues'] = []
    if (input.format === 'jsonl')
      cases = body
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => pending(JSON.parse(line)))
    else {
      const rawFile: unknown = JSON.parse(body)
      const frozen = z.object({ datasetHash: Sha256Schema, payload: q0Payload }).safeParse(rawFile)
      if (frozen.success) {
        if (payloadHash(JSON.stringify(canonical(frozen.data.payload))) !== frozen.data.datasetHash) throw new Error('INVALID_INPUT')
        name = frozen.data.payload.version
        cases = frozen.data.payload.questions.map((question) => {
          const id = uuidv7()
          issues.push({
            caseId: id,
            code: 'ORIGINAL_MAPPING_AND_HUMAN_REVIEW_REQUIRED',
            message:
              'Original raw references are retained as pending annotations; native coordinates, rubric and human confirmation are required.'
          })
          return DatasetCaseDraftSchema.parse({
            id,
            question: question.q,
            previousQuestion: question.prev,
            scenario: question.category,
            format: 'unknown',
            scope: null,
            expectedEvidence: [],
            expectedAnswer: '',
            mustPass: true,
            authorRef: null,
            annotationStatus: 'machine_suggested',
            requiresEvidence: true,
            pendingEvidence: question.goldAtoms.map((atom, index) => ({
              sourceKey: 'q0-atom-' + index,
              fact: atom.quote,
              reference: JSON.stringify({
                datasetHash: frozen.data.datasetHash,
                questionId: question.id,
                previousQuestion: question.prev ?? null,
                atom,
                sources: frozen.data.payload.sources.filter((source) => atom.sourceIds.includes(source.id))
              })
            })),
            rubric: { version: 'pending-human-rubric', criteria: [] }
          })
        })
      } else {
        const envelope = z
          .object({ schemaVersion: z.literal('knowledge-dataset-v1'), name: z.string().min(1).max(200), cases: z.array(z.unknown()) })
          .strict()
          .safeParse(rawFile)
        if (envelope.success) {
          name = envelope.data.name
          cases = envelope.data.cases.map(pending)
        } else if (Array.isArray(rawFile)) cases = rawFile.map(pending)
        else throw new Error('INVALID_INPUT')
      }
    }
    healthInputs.saveDataset.parse({ vaultId: opened.vaultId, name, cases, expectedVersion: 0 })
    return { state: 'preview', importId: uuidv7(), name, cases, issues, contentHash: datasetCollectionHash(cases, null) }
  })
}

type EvaluationAnalysisOperation = 'readEvaluationBreakdown' | 'readEvaluationCost'

function read<K extends EvaluationAnalysisOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (opened: OpenedRepresentationVault, actor: string, input: HealthInput<K>) => Promise<HealthOutputs[K]>
) {
  return healthOperation(name, raw, async (input) => {
    if (input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain(name, input, actor)
    }
    const owner = healthContext()
    if (owner.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    let result: HealthOutputs[K]
    try {
      result = await workResult(() => run({ connection: owner.connection, vaultId: owner.vaultId }, userId(), input))
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      throw cause
    }
    const current = healthContext()
    if (current.connection !== owner.connection || current.vaultId !== owner.vaultId) throw new Error('WRONG_VAULT')
    return result
  })
}

export function readEvaluationBreakdown(raw: HealthInput<'readEvaluationBreakdown'>) {
  return read('readEvaluationBreakdown', raw, breakdown)
}

export function readEvaluationCost(raw: HealthInput<'readEvaluationCost'>) {
  return read('readEvaluationCost', raw, cost)
}

function owner(vaultId: string) {
  const current = healthContext()
  if (current.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  return { connection: current.connection, vaultId: current.vaultId }
}

function result<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause: error })
    throw error
  }
}

export function listEvaluationDefinitions(raw: HealthInput<'listEvaluationDefinitions'>) {
  return healthOperation('listEvaluationDefinitions', raw, (input) => {
    if (input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain('listEvaluationDefinitions', input, actor)
    }
    return result(() => listDefinitions(owner(input.vaultId), input))
  })
}

export function configureEvaluationDefinition(raw: HealthInput<'configureEvaluationDefinition'>) {
  return healthOperation('configureEvaluationDefinition', raw, (input) =>
    result(() => {
      const opened = owner(input.vaultId),
        configured = configureDefinition(opened, userId(), input)
      try {
        notifyHealthCommit('evaluation', opened.vaultId, [configured.configurationId])
      } catch {
        // A window notification cannot turn an already stored configuration into
        // a failed write. No model invocation is part of this operation.
      }
      return configured
    })
  )
}

export function previewConfiguredEvaluation(raw: HealthInput<'previewConfiguredEvaluation'>) {
  return healthOperation('previewConfiguredEvaluation', raw, (input) =>
    workResult(() => previewConfiguredEvaluationWork(owner(input.vaultId), userId(), input))
  )
}

export function previewRetrievalEvaluation(raw: HealthInput<'previewRetrievalEvaluation'>) {
  return healthOperation('previewRetrievalEvaluation', raw, (input) =>
    workResult(() => previewRetrievalEvaluationWork(owner(input.vaultId), userId(), input))
  )
}

type CalibrationOperation =
  | 'createJudgeStudy'
  | 'listJudgeStudies'
  | 'readJudgeStudy'
  | 'prepareJudgeHumanReview'
  | 'submitJudgeHumanReview'
  | 'listJudgeHumanReviews'

async function calibrated<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await workResult(read)
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    const mapped =
      cause instanceof z.ZodError || cause instanceof SyntaxError || code === 'JUDGE_STUDY_PARTITION_INCOMPLETE'
        ? 'INVALID_INPUT'
        : /(?:RESTRICTED|UNAUTHORIZED|PERMISSION_CHANGED)$/.test(code)
          ? 'RESTRICTED'
          : /RESOURCE_LIMIT$/.test(code)
            ? 'RESOURCE_LIMIT'
            : /(?:TOKEN_EXPIRED|VERSION_CONFLICT|IDEMPOTENCY_CONFLICT)$/.test(code)
              ? 'STALE_PREVIEW'
              : /(?:ALREADY_FROZEN|ALREADY_OBSERVED|CHANGED|CURSOR_STALE|NONCANONICAL_SAMPLE)$/.test(code)
                ? 'STALE_INPUT'
                : /(?:JUDGE_|DATASET_).*(?:UNAVAILABLE|NOT_FOUND)$/.test(code)
                  ? 'NOT_FOUND'
                  : null
    if (mapped) throw new Error(mapped, { cause })
    throw cause
  }
}

function calibrationOperation<K extends CalibrationOperation>(
  name: K,
  raw: HealthInput<K>,
  read: (opened: OpenedRepresentationVault, actor: string, input: HealthInput<K>) => HealthOutputs[K] | Promise<HealthOutputs[K]>
) {
  return healthOperation(name, raw, async (input) => {
    const owner = healthContext()
    if (owner.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    const result = await calibrated(() => read({ connection: owner.connection, vaultId: owner.vaultId }, userId(), input))
    const current = healthContext()
    if (current.connection !== owner.connection || current.vaultId !== owner.vaultId) throw new Error('WRONG_VAULT')
    return result
  })
}

function notified(vaultId: string, id: string): void {
  try {
    notifyHealthCommit('evaluation', vaultId, [id])
  } catch {
    // A closing window cannot change a committed study or human review into
    // a failed write. Receipts contain only their original actual identities.
  }
}

export function createJudgeStudy(raw: HealthInput<'createJudgeStudy'>) {
  return calibrationOperation('createJudgeStudy', raw, async (opened, actor, value) => {
    const result = await calibration.createJudgeStudy(opened, actor, value.input)
    notified(opened.vaultId, result.id)
    return result
  })
}

export function listJudgeStudies(raw: HealthInput<'listJudgeStudies'>) {
  return calibrationOperation('listJudgeStudies', raw, (opened, actor, value) =>
    calibration.listJudgeStudies(opened, actor, healthInputs.listJudgeStudies.parse(value).input)
  )
}

export function readJudgeStudy(raw: HealthInput<'readJudgeStudy'>) {
  return calibrationOperation('readJudgeStudy', raw, (opened, actor, value) => calibration.readJudgeStudy(opened, actor, value.studyId))
}

export function prepareJudgeHumanReview(raw: HealthInput<'prepareJudgeHumanReview'>) {
  return calibrationOperation('prepareJudgeHumanReview', raw, (opened, actor, value) =>
    calibration.prepareJudgeHumanReview(opened, actor, value.input)
  )
}

export function submitJudgeHumanReview(raw: HealthInput<'submitJudgeHumanReview'>) {
  return calibrationOperation('submitJudgeHumanReview', raw, (opened, actor, value) => {
    const result = calibration.submitJudgeHumanReview(opened, actor, value.input)
    notified(opened.vaultId, result.studyId)
    return result
  })
}

export function listJudgeHumanReviews(raw: HealthInput<'listJudgeHumanReviews'>) {
  return calibrationOperation('listJudgeHumanReviews', raw, (opened, actor, value) =>
    calibration.listJudgeHumanReviews(opened, actor, value.input)
  )
}

function currentOwner(vaultId?: string, actor?: string | null) {
  const { connection, vaultId: currentVaultId } = healthContext()
  if (vaultId && vaultId !== currentVaultId) throw new Error('WRONG_VAULT')
  if (connection.readonly) throw new Error('READ_ONLY_SCOPE')
  const principal = actor === undefined ? userId() : actor
  if (!principal) throw new Error('RESTRICTED')
  return { opened: { connection, vaultId: currentVaultId }, actor: principal }
}

function notifyCommitted(kind: 'governance' | 'gate', vaultId: string, ids: string[]) {
  try {
    notifyHealthCommit(kind, vaultId, ids)
  } catch {
    /* The committed version/result remains the recovery receipt if a window closes during notification. */
  }
}

/** Preserve fixed public errors while keeping owner diagnostics and receipts
 * inside Main. A rejected token never becomes a different action or target. */
async function publicationResult<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    if (['PREVIEW_UNAVAILABLE', 'IDEMPOTENCY_CONFLICT'].includes(code)) throw new Error('STALE_PREVIEW', { cause })
    if (code === 'QUALITY_GATE_BLOCKED') throw new Error('GATE_BLOCKED', { cause })
    if (code === 'GATE_POLICY_UNCONFIGURED') throw new Error('GATE_UNCONFIGURED', { cause })
    if (['ROLLBACK_BLOCKED', 'ROLLBACK_CONFLICTING_WORK', 'ROLLBACK_INTEGRITY_FAILED'].includes(code))
      throw new Error('GATE_BLOCKED', { cause })
    if (['ROLLBACK_TARGET_UNAVAILABLE', 'ROLLBACK_PUBLICATION_MISMATCH', 'PUBLICATION_CONFIRMATION_RACED'].includes(code))
      throw new Error('STALE_PREVIEW', { cause })
    if (['CANDIDATE_UNAVAILABLE', 'CANDIDATE_NOT_REJECTABLE'].includes(code)) throw new Error('STALE_INPUT', { cause })
    throw cause
  }
}

export function saveGatePolicy(raw: HealthInput<'saveGatePolicy'>) {
  return healthOperation('saveGatePolicy', raw, (input) => {
    const { opened, actor } = currentOwner(input.vaultId)
    return publicationResult(() => {
      const result = new QualityGates(opened, actor).savePolicy(input)
      notifyCommitted('governance', opened.vaultId, [result.id])
      return result
    })
  })
}

export function gate(raw: HealthInput<'gate'>) {
  return healthOperation('gate', raw, async (input) => {
    const { opened, actor } = currentOwner(input.vaultId)
    const result = await publicationResult(() => new QualityGates(opened, actor).gate(input))
    notifyCommitted('gate', opened.vaultId, [input.candidateManifestId, input.evalRunId])
    return result
  })
}

export function gateContext(raw: HealthInput<'gateContext'>) {
  return healthOperation('gateContext', raw, async (input) => {
    const { opened, actor } = currentOwner(input.vaultId, readCurrentUserId()),
      result = await publicationResult(() => readGateContext(opened, actor, input))
    if (readCurrentUserId() !== actor) throw new Error('PERMISSION_CHANGED')
    const current = currentOwner(input.vaultId, actor)
    if (current.opened.connection !== opened.connection) throw new Error('PERMISSION_CHANGED')
    return result
  })
}

export function previewPublication(raw: HealthInput<'previewPublication'>) {
  return healthOperation('previewPublication', raw, (input) => {
    const { opened, actor } = currentOwner(input.vaultId)
    return publicationResult(() => new PublicationOwner(opened, actor).previewPublication(input))
  })
}

export function confirmPublication(raw: HealthInput<'confirmPublication'>) {
  return healthOperation('confirmPublication', raw, (input) => {
    const { opened, actor } = currentOwner()
    return publicationResult(() => new PublicationOwner(opened, actor).confirmPublication(input))
  })
}

export function previewRejection(raw: HealthInput<'previewRejection'>) {
  return healthOperation('previewRejection', raw, (input) => {
    const { opened, actor } = currentOwner(input.vaultId)
    return publicationResult(() => new PublicationOwner(opened, actor).previewRejection(input))
  })
}

export function confirmRejection(raw: HealthInput<'confirmRejection'>) {
  return healthOperation('confirmRejection', raw, (input) => {
    const { opened, actor } = currentOwner()
    return publicationResult(() => new PublicationOwner(opened, actor).confirmRejection(input))
  })
}
