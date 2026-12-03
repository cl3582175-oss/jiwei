import { hashFrozenEvaluation as hashQ0 } from '../../src/main/services/knowledgeHealth/evaluationHash'
export { hashQ0 }
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { normalizeGold, type EvalHit } from './ragMetrics'
import type { Job } from '../../src/shared/types'

export const Q0_CATEGORIES = ['identifier', 'table_number', 'multi', 'negation', 'whole_document', 'code', 'followup'] as const
export const Q0_INGEST_WAIT_PROTOCOL = 'ordinary-latest-success-v1'

/** Evaluation observation only; this does not grant indexing authority.
 * source.segment can finish before requestIndex's async resource check enqueues
 * ordinary ingestion, so an empty or merely terminal queue is not completion. */
export function q0SourceIngestionComplete(jobs: readonly Pick<Job, 'kind' | 'key' | 'status' | 'createdAt'>[], sourceId: string): boolean {
  const owned = jobs.filter((job) => job.key?.endsWith(sourceId)),
    ingests = owned.filter((job) => job.kind === 'ingest.project')
  if (!ingests.length || owned.some((job) => ['queued', 'running'].includes(job.status))) return false
  const latest = Math.max(...ingests.map((job) => job.createdAt))
  // The public DTO has no request ordinal. Equal newest timestamps with an
  // unsuccessful execution cannot attest which execution is current.
  return ingests.filter((job) => job.createdAt === latest).every((job) => job.status === 'done')
}

const locatorSchema = z
  .object({
    sourceId: z.string(),
    rawPath: z.string(),
    rawSha256: z.string(),
    field: z.string(),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    page: z.number().int().positive().optional()
  })
  .strict()
  .refine((value) => value.end > value.start)
const atomSchema = z
  .object({
    id: z.string().min(1),
    sourceIds: z.array(z.string().min(1)).nonempty(),
    quote: z.string().min(1),
    requiredFragments: z.array(z.string().min(1)).nonempty(),
    matchPolicy: z.enum(['same_hit', 'source_union']).optional(),
    locators: z.array(locatorSchema)
  })
  .strict()
const questionSchema = z
  .object({
    id: z.string().min(1),
    category: z.string().min(1),
    q: z.string().min(1).max(8000),
    prev: z.string().optional(),
    scopeSourceIds: z.array(z.string()),
    goldAtoms: z.array(atomSchema).nonempty(),
    originQuestionId: z.string().optional()
  })
  .strict()
const sourceSchema = z
  .object({
    id: z.string().min(1),
    path: z.string().min(1),
    filename: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    origin: z.string(),
    referencePath: z.string(),
    referenceSha256: z.string()
  })
  .strict()
const payloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: z.string().min(1),
    categories: z.array(z.string()).nonempty(),
    sources: z.array(sourceSchema),
    questions: z.array(questionSchema).nonempty()
  })
  .passthrough()
export type Q0Question = z.infer<typeof questionSchema>
export type Q0Payload = z.infer<typeof payloadSchema>
export interface Q0IndexState {
  manifestId: string
  memberHash: string
  profileId?: string | null
  compatibilityEpoch?: string | null
  roots: { type: string; id: string; revisionId: string }[]
}

/** Observation only, never a grant to read or publish product evidence. */
export function assertQ0FrozenIndex(state: Q0IndexState, bindings: Record<string, string>, expected?: string): string {
  const ids = [...new Set(Object.values(bindings))].sort()
  if (
    !state.manifestId ||
    !state.memberHash ||
    state.roots.some((root) => root.type !== 'source' || !root.revisionId) ||
    JSON.stringify(state.roots.map((root) => root.id).sort()) !== JSON.stringify(ids)
  )
    throw new Error('Q0_FROZEN_ROOTS_MISMATCH')
  const fingerprint = hashQ0({ ...state, roots: [...state.roots].sort((a, b) => a.id.localeCompare(b.id)) })
  if (expected && fingerprint !== expected) throw new Error('Q0_FROZEN_INDEX_CHANGED')
  return fingerprint
}

/** A frozen version is read-only. Verify its envelope before trusting or running any case. */
export function readQ0Dataset(path: string): { datasetHash: string; payload: Q0Payload } {
  const raw = z
    .object({ datasetHash: z.string(), payload: z.unknown() })
    .strict()
    .parse(JSON.parse(readFileSync(path, 'utf8')))
  if (hashQ0(raw.payload) !== raw.datasetHash) throw new Error('Q0_HASH_MISMATCH')
  const payload = payloadSchema.parse(raw.payload)
  for (const category of payload.categories)
    if (payload.questions.filter((question) => question.category === category).length < 5) throw new Error('Q0_CATEGORY_UNDERSIZED')
  if (Q0_CATEGORIES.some((category) => !payload.categories.includes(category))) throw new Error('Q0_CATEGORY_MISSING')
  const sourceIds = new Set(payload.sources.map((source) => source.id))
  if (
    sourceIds.size !== payload.sources.length ||
    new Set(payload.questions.map((question) => question.id)).size !== payload.questions.length
  )
    throw new Error('Q0_DUPLICATE_ID')
  for (const question of payload.questions) {
    if (!payload.categories.includes(question.category)) throw new Error('Q0_CATEGORY_UNKNOWN')
    if (question.category === 'followup' && !question.prev?.trim()) throw new Error('Q0_FOLLOWUP_MISSING_HISTORY')
    if (new Set(question.goldAtoms.map((atom) => atom.id)).size !== question.goldAtoms.length) throw new Error('Q0_DUPLICATE_ATOM')
    for (const id of [...question.scopeSourceIds, ...question.goldAtoms.flatMap((atom) => atom.sourceIds)])
      if (!sourceIds.has(id)) throw new Error('Q0_SOURCE_NOT_FROZEN')
    for (const atom of question.goldAtoms) {
      if (!atom.locators.length || atom.requiredFragments.some((fragment) => !compact(atom.quote).includes(compact(fragment))))
        throw new Error('Q0_GOLD_NOT_ANCHORED')
      for (const locator of atom.locators) if (!atom.sourceIds.includes(locator.sourceId)) throw new Error('Q0_GOLD_WRONG_SOURCE')
    }
  }
  return { datasetHash: raw.datasetHash, payload }
}

// Only presentation normalization: preserve digits, decimal points, units and negation.
const compact = (value: string) => normalizeGold(value).normalize('NFKC').toLowerCase().replace(/[\s|]/gu, '')

export function scoreQ0Question(question: Q0Question, hits8: EvalHit[], hits30: EvalHit[], bindings: Record<string, string>) {
  const ranks = (hits: EvalHit[], limit: number) =>
    question.goldAtoms.map((atom) => {
      const accepted = new Set(atom.sourceIds.flatMap((id) => (bindings[id] ? [bindings[id]] : [])))
      if (atom.matchPolicy === 'source_union') {
        // A coherent table/model record still uses same_hit. An explicitly
        // declared multi-span atom may accumulate support within one physical
        // accepted source, never combine fragments across different versions.
        const completed = [...accepted].flatMap((parentId) => {
          const fragmentRanks = atom.requiredFragments.map((fragment) =>
            hits
              .slice(0, limit)
              .findIndex((hit) => hit.parentId === parentId && compact(`${hit.heading ?? ''}\n${hit.text}`).includes(compact(fragment)))
          )
          return fragmentRanks.every((rank) => rank >= 0) ? [Math.max(...fragmentRanks) + 1] : []
        })
        return completed.length ? Math.min(...completed) : null
      }
      const rank = hits
        .slice(0, limit)
        .findIndex(
          (hit) =>
            accepted.has(hit.parentId) &&
            atom.requiredFragments.every((fragment) => compact(`${hit.heading ?? ''}\n${hit.text}`).includes(compact(fragment)))
        )
      return rank < 0 ? null : rank + 1
    })
  const atomRanks8 = ranks(hits8, 8),
    atomRanks30 = ranks(hits30, 30)
  return {
    id: question.id,
    category: question.category,
    recall8: atomRanks8.filter((rank) => rank !== null).length / atomRanks8.length,
    recall30: atomRanks30.filter((rank) => rank !== null).length / atomRanks30.length,
    evidenceHit8: Number(atomRanks8.every((rank) => rank !== null)),
    evidenceHit30: Number(atomRanks30.every((rank) => rank !== null)),
    atomRanks8,
    atomRanks30
  }
}
export type Q0RetrievalScore = ReturnType<typeof scoreQ0Question>

/** Resume the same immutable application run, never substitute stored scores
 * for returned evidence or silently remove cases that have not run yet. */
export function restoreQ0Retrieval(
  raw: unknown,
  identity: { datasetHash: string; commit: string; label: string },
  questions: Q0Question[],
  bindings: Record<string, string>
) {
  const hit = z
    .object({
      text: z.string(),
      title: z.string(),
      heading: z.string().optional(),
      locator: z.string().nullable().optional(),
      parentType: z.string(),
      parentId: z.string(),
      ownerId: z.string(),
      score: z.number().finite(),
      sim: z.number().finite().optional()
    })
    .passthrough()
  const saved = z
    .object({
      datasetHash: z.string(),
      commit: z.string(),
      label: z.string(),
      mode: z.literal('retrieval'),
      bindings: z.record(z.string(), z.string()),
      retrievalRows: z.array(z.object({ id: z.string(), hits8: z.array(hit).max(8), hits30: z.array(hit).max(30) }).passthrough())
    })
    .passthrough()
    .parse(raw)
  if (
    saved.datasetHash !== identity.datasetHash ||
    saved.commit !== identity.commit ||
    saved.label !== identity.label ||
    hashQ0(saved.bindings) !== hashQ0(bindings)
  )
    throw new Error('Q0_RETRIEVAL_RESUME_MISMATCH')
  if (new Set(saved.retrievalRows.map((row) => row.id)).size !== saved.retrievalRows.length) throw new Error('Q0_DUPLICATE_RESULT')
  return saved.retrievalRows.map((row) => {
    const question = questions.find((question) => question.id === row.id)
    if (!question) throw new Error('Q0_RESUME_CASE_NOT_FROZEN')
    return { ...row, ...scoreQ0Question(question, row.hits8, row.hits30, bindings) }
  })
}
export interface Q0AnswerScore {
  id: string
  score?: { correct: number; complete: number } | null
  error?: string | null
}
/** A failed judge reuses its completed original. A terminal unfinished answer
 * remains an archived attempt; an unsettled request must not be overlapped. */
export function resumeQ0Answer<T extends { message: { status: string } }>(previous?: { response?: T; answerAttempts?: T[] }) {
  const answerAttempts = [...(previous?.answerAttempts ?? [])]
  const response = previous?.response
  if (!response) return { response: undefined, answerAttempts }
  if (response.message.status === 'done') return { response, answerAttempts }
  if (!['stopped', 'error'].includes(response.message.status)) throw new Error('Q0_ANSWER_UNSETTLED')
  return { response: undefined, answerAttempts: [...answerAttempts, response] }
}
export interface Q0CategoryScore {
  expected: number
  retrievalMeasured: number
  answerMeasured: number
  recall8: number | null
  recall30: number | null
  evidenceHit8: number | null
  evidenceHit30: number | null
  answerAccuracy: number | null
}
export function summarizeQ0(
  questions: Q0Question[],
  retrieval: Q0RetrievalScore[],
  answers: Q0AnswerScore[]
): Record<string, Q0CategoryScore> {
  if (new Set(retrieval.map((row) => row.id)).size !== retrieval.length || new Set(answers.map((row) => row.id)).size !== answers.length)
    throw new Error('Q0_DUPLICATE_RESULT')
  return Object.fromEntries(
    [...new Set(questions.map((question) => question.category))].map((category) => {
      const cases = questions.filter((question) => question.category === category),
        ids = new Set(cases.map((question) => question.id))
      const rows = retrieval.filter((row) => ids.has(row.id)),
        judged = answers.filter((row) => ids.has(row.id) && !row.error && row.score)
      const average = (key: 'recall8' | 'recall30' | 'evidenceHit8' | 'evidenceHit30') =>
        rows.length === cases.length ? rows.reduce((sum, row) => sum + row[key], 0) / cases.length : null
      return [
        category,
        {
          expected: cases.length,
          retrievalMeasured: rows.length,
          answerMeasured: judged.length,
          recall8: average('recall8'),
          recall30: average('recall30'),
          evidenceHit8: average('evidenceHit8'),
          evidenceHit30: average('evidenceHit30'),
          answerAccuracy:
            judged.length === cases.length
              ? judged.filter((row) => row.score!.correct === 2 && row.score!.complete === 2).length / cases.length
              : null
        }
      ]
    })
  )
}

/** Compare every measured metric, never just an aggregate. Unknown is not zero or a pass. */
export function q0Regressions(before: Record<string, Q0CategoryScore>, after: Record<string, Q0CategoryScore>) {
  const regressions: { category: string; metric: string; before: number; after: number | null; reason: 'decreased' | 'unmeasured' }[] = []
  for (const [category, previous] of Object.entries(before))
    for (const metric of ['recall8', 'recall30', 'evidenceHit8', 'evidenceHit30', 'answerAccuracy'] as const) {
      const a = previous[metric],
        b = after[category]?.[metric] ?? null
      if (a !== null && (b === null || Math.round((a - b) * 1e9) > 30_000_000))
        regressions.push({ category, metric, before: a, after: b, reason: b === null ? 'unmeasured' : 'decreased' })
    }
  return regressions
}
