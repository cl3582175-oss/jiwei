import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { Sha256Schema, DomainIdSchema } from '../../src/shared/ragCore'
import { assertCompleteQ0Answers, type Q0AnswerCollectionRow } from './ragQ0AnswerPhase'
import { assertQ0FrozenIndex, hashQ0, readQ0Dataset, type Q0IndexState } from './ragQ0'

export const Q0_JUDGE_PLAN_PROTOCOL = 'q0-main-owned-judge-plan-v1' as const
export interface Q0JudgeFileRef {
  path: string
  sha256: string
}
const pathSchema = z.string().min(1).refine(isAbsolute),
  fileSchema = z.strictObject({ path: pathSchema, sha256: Sha256Schema }),
  collectionSchema = z.strictObject({
    protocol: z.literal('q0-answer-collection-v1'),
    applicationCommit: z.string().regex(/^[a-f0-9]{40}$/),
    label: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    userData: pathSchema,
    dataset: fileSchema.extend({ datasetHash: Sha256Schema }),
    library: fileSchema,
    indexSnapshot: fileSchema,
    indexFingerprint: Sha256Schema,
    answers: fileSchema,
    expected: z.literal(35),
    answersGenerated: z.literal(35),
    judges: z.literal(0),
    answerAccuracy: z.null(),
    stageAccepted: z.literal(false),
    cases: z
      .array(
        z.strictObject({
          id: z.string().min(1),
          conversationId: z.string().min(1),
          messageId: z.string().min(1),
          capturedResponseHash: Sha256Schema,
          judge_not_run: z.literal(true)
        })
      )
      .length(35),
    authority: z.literal(
      'Collection identity only. Judge planning must revalidate all actual stored message owners and dependencies in Main.'
    )
  }),
  stateSchema = z.strictObject({
    manifestId: z.string().min(1),
    memberHash: z.string().min(1),
    profileId: z.string().nullable().optional(),
    compatibilityEpoch: z.string().nullable().optional(),
    roots: z.array(z.strictObject({ type: z.literal('source'), id: z.string().min(1), revisionId: DomainIdSchema })).min(1)
  }),
  rawSchema = z.object({
    datasetHash: Sha256Schema,
    commit: z.string(),
    label: z.string(),
    mode: z.literal('answers-only'),
    phaseProtocol: z.literal('q0-answer-collection-v1'),
    stageAccepted: z.literal(false),
    userData: pathSchema,
    bindings: z.record(z.string(), z.string().min(1)),
    frozenIndex: z.object({ fingerprint: Sha256Schema, state: stateSchema, snapshot: fileSchema }),
    answerModel: z.literal('deepseek-flash'),
    judgeModel: z.null(),
    judgeProtocol: z.null(),
    judgeRuntimeProtocol: z.null(),
    judgeEffort: z.null(),
    judgeTransport: z.null(),
    judgeOwnerSha256: z.null(),
    retrievalRows: z.array(z.unknown()).length(0),
    errors: z.array(z.unknown()).length(0),
    sameProviderJudgeBias: z.literal(false),
    answers: z.array(z.unknown()).length(35)
  })

export function readQ0JudgeFile(ref: Q0JudgeFileRef, immutable = false): Buffer {
  fileSchema.parse({ path: ref.path, sha256: ref.sha256 })
  const path = realpathSync(ref.path),
    stat = statSync(path)
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || (immutable && (stat.mode & 0o222) !== 0)) throw new Error('Q0_JUDGE_FILE_CHANGED')
  const bytes = readFileSync(path)
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw new Error('Q0_JUDGE_FILE_CHANGED')
  return bytes
}

/** An immutable collection is identity data, never a cloud grant or an owner.
 * Main must independently re-read all actual message and dependency owners. */
export function readQ0JudgeCollection(ref: Q0JudgeFileRef) {
  try {
    const manifest = collectionSchema.parse(JSON.parse(readQ0JudgeFile(ref, true).toString('utf8'))),
      raw = rawSchema.parse(JSON.parse(readQ0JudgeFile(manifest.answers, true).toString('utf8'))),
      frozen = readQ0Dataset(manifest.dataset.path),
      rows = raw.answers as Q0AnswerCollectionRow[],
      library = z
        .object({ datasetHash: Sha256Schema, userData: pathSchema, bindings: z.record(z.string(), z.string().min(1)) })
        .parse(JSON.parse(readQ0JudgeFile(manifest.library).toString('utf8'))),
      index = z.object({ state: stateSchema }).parse(JSON.parse(readQ0JudgeFile(manifest.indexSnapshot).toString('utf8')))
    readQ0JudgeFile(manifest.dataset)
    assertCompleteQ0Answers(frozen.payload.questions, rows)
    const same = (a: unknown, b: unknown) => hashQ0(a) === hashQ0(b)
    if (
      frozen.datasetHash !== manifest.dataset.datasetHash ||
      raw.datasetHash !== frozen.datasetHash ||
      library.datasetHash !== frozen.datasetHash ||
      raw.commit !== manifest.applicationCommit ||
      raw.label !== manifest.label ||
      realpathSync(raw.userData) !== realpathSync(manifest.userData) ||
      realpathSync(library.userData) !== realpathSync(manifest.userData) ||
      !same(raw.bindings, library.bindings) ||
      !same(Object.keys(raw.bindings).sort(), frozen.payload.sources.map((source) => source.id).sort()) ||
      !same(raw.frozenIndex.snapshot, manifest.indexSnapshot) ||
      !same(raw.frozenIndex.state, index.state) ||
      raw.frozenIndex.fingerprint !== manifest.indexFingerprint ||
      assertQ0FrozenIndex(index.state, raw.bindings) !== manifest.indexFingerprint ||
      new Set(manifest.cases.map((item) => item.id)).size !== 35 ||
      manifest.cases.some((item) => {
        const row = rows.find((row) => row.id === item.id)
        return (
          !row?.response ||
          row.response.conversationId !== item.conversationId ||
          row.response.message.id !== item.messageId ||
          hashQ0(row.response) !== item.capturedResponseHash
        )
      })
    )
      throw new Error('Q0_JUDGE_COLLECTION_UNVERIFIED')
    const runtimeSources = Object.fromEntries(
      Object.entries(raw.bindings).map(([alias, sourceId]) => {
        const root = index.state.roots.find((root) => root.id === sourceId)
        if (!root) throw new Error('Q0_JUDGE_COLLECTION_UNVERIFIED')
        return [alias, { sourceId, revisionId: root.revisionId }]
      })
    )
    return { manifest, frozen, rows, bindings: raw.bindings, index: index.state as Q0IndexState, runtimeSources }
  } catch {
    throw new Error('Q0_JUDGE_COLLECTION_UNVERIFIED')
  }
}

export type Q0JudgeCollection = ReturnType<typeof readQ0JudgeCollection>
export function assertQ0JudgeCollectionRun(
  collection: Q0JudgeCollection,
  run: {
    applicationCommit: string
    label: string
    dataset: Pick<Q0JudgeCollection['manifest']['dataset'], 'datasetHash' | 'sha256'>
    indexFingerprint: string | undefined
    userData: string
    libraryPath: string
    bindings: Record<string, string>
  }
): void {
  if (
    collection.manifest.applicationCommit !== run.applicationCommit ||
    collection.manifest.label !== run.label ||
    collection.manifest.dataset.datasetHash !== run.dataset.datasetHash ||
    collection.manifest.dataset.sha256 !== run.dataset.sha256 ||
    collection.manifest.indexFingerprint !== run.indexFingerprint ||
    realpathSync(collection.manifest.userData) !== realpathSync(run.userData) ||
    realpathSync(collection.manifest.library.path) !== realpathSync(run.libraryPath) ||
    hashQ0(collection.bindings) !== hashQ0(run.bindings)
  )
    throw new Error('Q0_JUDGE_COLLECTION_RUN_MISMATCH')
}

export interface Q0JudgePlanCase {
  caseId: string
  conversationId: string
  messageId: string
  inputHash: string
  messageHash: string
  systemHash: string
  userHash: string
  contextPlanHash: string
  previous?: { messageId: string; messageHash: string }
}
export interface Q0JudgePlanMetadata {
  protocol: typeof Q0_JUDGE_PLAN_PROTOCOL
  collection: Q0JudgeFileRef
  dataset: Q0JudgeCollection['manifest']['dataset']
  library: Q0JudgeFileRef
  indexSnapshot: Q0JudgeFileRef
  indexFingerprint: string
  applicationCommit: string
  label: string
  userData: string
  vaultId: string
  ownerHash: string
  rubricHash: string
  providerId: string
  endpointIdentity: string
  model: 'deepseek-flash'
  effort: 'high'
  expected: 35
  cases: Q0JudgePlanCase[]
  sources: { rootRef: { vaultId: string; entityType: 'source' | 'note'; entityId: string }; revisionId: string; original: Q0JudgeFileRef }[]
  createdAt: string
  expiresAt: number
  authority: 'Metadata only. A private Main owner and a current native permission receipt are required for every physical send.'
}
