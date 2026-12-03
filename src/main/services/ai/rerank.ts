import { createHash } from 'node:crypto'
import { z } from 'zod'
import { NativeCellMetadataSchema, SourceSpanRefSchema, type SourceSpanRef } from '@shared/ragCore'
import type { SearchHit } from '@shared/types'
import { nativeCellFieldValues } from '../../lib/nativeCellFields'
import type { EvidenceCandidate } from './evidenceSelection'

export const LEGACY_RERANK_INPUT_PROTOCOL = 'local-rerank-input-v1'
export const RERANK_INPUT_PROTOCOL = 'local-rerank-input-v2'
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const profileSchema = z.strictObject({
  id: z.string().min(1).max(128),
  version: z.string().min(1).max(128),
  modelHash: digest,
  runtimeHash: digest,
  serializationVersion: z.enum([LEGACY_RERANK_INPUT_PROTOCOL, RERANK_INPUT_PROTOCOL]),
  maxInputTokens: z.number().int().positive().safe()
})
export const rerankerCalibrationSchema = z
  .strictObject({
    version: z.literal('piecewise-rank-v1'),
    revision: z.string().min(1).max(128),
    profileHash: digest,
    datasetHash: digest,
    /** Empirical ranking units, never probabilities of factual correctness. */
    points: z
      .array(z.strictObject({ rawScore: z.number().finite(), rankScore: z.number().finite().nonnegative() }))
      .min(2)
      .max(256)
  })
  .refine(
    (value) =>
      value.points.every(
        (point, i) => !i || (point.rawScore > value.points[i - 1].rawScore && point.rankScore >= value.points[i - 1].rankScore)
      ) && value.points[0].rankScore < value.points[value.points.length - 1].rankScore
  )

export interface RerankInput {
  protocol: z.infer<typeof profileSchema>['serializationVersion']
  profileHash: string
  calibrationHash: string
  inputHash: string
  query: string
  documents: readonly Readonly<{ key: string; text: string }>[]
}
/** Main-only dependency supplied by component admission. Its owner verifies
 * installed artifacts and the original calibration report and retains lifecycle
 * ownership. This consumer neither installs a model nor selects a cloud fallback.
 * There is no default admitted reranker. Engineering doubles are not admission.
 */
export interface RerankerLease {
  profile: z.infer<typeof profileSchema>
  calibration: z.infer<typeof rerankerCalibrationSchema>
  assertCurrent(): void
  /** Counts the complete model-specific query/document template, including overhead. */
  count(input: Readonly<RerankInput>, signal?: AbortSignal): Promise<unknown>
  score(input: Readonly<RerankInput>, signal?: AbortSignal): Promise<unknown>
}
export type RerankerStatus =
  | { state: 'available'; profileId: string; profileVersion: string; profileHash: string; calibrationHash: string }
  | { state: 'reranker_unavailable'; reasonCode: string }

export interface RerankOwner {
  assertCurrent(): void
  authorize(): boolean
  signal?: AbortSignal
  deadline?: number
}
export type RerankCandidate<T extends SearchHit> = EvidenceCandidate<T> & { prior?: number }
export interface RerankResult<T extends SearchHit> {
  status: RerankerStatus
  candidates: readonly EvidenceCandidate<T>[]
  rawScores: { key: string; rawScore: number; rankScore: number }[]
}
export function rerankerUnavailable<T extends SearchHit>(candidates: readonly RerankCandidate<T>[], reasonCode: string): RerankResult<T> {
  return { status: { state: 'reranker_unavailable', reasonCode }, candidates, rawScores: [] }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key]))
        .join(',') +
      '}'
    )
  return JSON.stringify(value)
}
export const rerankerDigest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex')
export class RerankerUnavailable extends Error {}
const countsSchema = z.strictObject({
  inputHash: digest,
  counts: z.array(z.strictObject({ key: z.string(), tokens: z.number().int().positive().safe() }))
})
const scoresSchema = z.strictObject({
  inputHash: digest,
  profileHash: digest,
  calibrationHash: digest,
  scores: z.array(z.strictObject({ key: z.string(), rawScore: z.number().finite() }))
})
const completeKeys = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && new Set(actual).size === actual.length && actual.every((key) => expected.includes(key))

const nativeCellEvidenceSchema = z.object({
  kind: z.literal('native_cell_fields'),
  body: z.string(),
  cells: z.array(
    z.object({
      nativeRef: z.object({ location: z.object({ sheetName: z.string().optional() }) }),
      cell: NativeCellMetadataSchema
    })
  )
})

const contextualCellEvidenceSchema = nativeCellEvidenceSchema
  .extend({
    cells: z.array(
      z.object({
        // Validation preserves the original property order used by the first
        // reranker protocol when it hashes the source span as delivered.
        nativeRef: z.custom<SourceSpanRef>((value) => SourceSpanRefSchema.safeParse(value).success),
        cell: NativeCellMetadataSchema.omit({ declaredUnit: true, unitProvenance: true, textOverride: true, headerOverride: true }).extend({
          unitContext: z
            .strictObject({
              value: z.string(),
              origin: z.enum(['table_column', 'human_correction', 'untracked']),
              rawCellUnit: z.string().nullable().optional()
            })
            .nullable()
        })
      })
    )
  })
  .transform(({ cells, ...evidence }) => ({
    ...evidence,
    cells: cells.map(({ nativeRef, cell: { unitContext, ...cell } }) => ({
      nativeRef,
      cell: nativeCellFieldValues({ nativeRef, cell: { ...cell, declaredUnit: unitContext?.value ?? null } })
    }))
  }))

function rerankText(hit: SearchHit, protocol: RerankInput['protocol']): string {
  const format = hit.evidence?.fieldSelection?.representation
  if (format !== 'native_cell_fields_v1' && format !== 'native_cell_fields_v2') return hit.text
  if (protocol === LEGACY_RERANK_INPUT_PROTOCOL && format === 'native_cell_fields_v1') return hit.text
  // Both approved profiles keep the cell fields used at calibration time.
  // The provenance added for answering is carried in the citation itself.
  const schema = format === 'native_cell_fields_v2' ? contextualCellEvidenceSchema : nativeCellEvidenceSchema
  const { kind, body, cells } = schema.parse(JSON.parse(hit.text))
  if (protocol === LEGACY_RERANK_INPUT_PROTOCOL) return JSON.stringify({ kind, body, cells })
  return (
    body +
    '\n' +
    JSON.stringify(
      cells.map(({ nativeRef, cell }) => ({
        sheet: 'sheetName' in nativeRef.location ? nativeRef.location.sheetName : undefined,
        cell
      }))
    )
  )
}

function calibrated(raw: number, points: RerankerLease['calibration']['points']): number {
  if (raw < points[0].rawScore || raw > points[points.length - 1].rawScore) throw new RerankerUnavailable('RERANKER_CALIBRATION_RANGE')
  for (let i = 1; i < points.length; i++) {
    if (raw > points[i].rawScore) continue
    const left = points[i - 1],
      right = points[i]
    return left.rankScore + ((raw - left.rawScore) / (right.rawScore - left.rawScore)) * (right.rankScore - left.rankScore)
  }
  throw new RerankerUnavailable('RERANKER_CALIBRATION_RANGE')
}

export async function rerankEvidence<T extends SearchHit>(
  query: string,
  candidates: readonly RerankCandidate<T>[],
  owner: RerankOwner & { lease?: RerankerLease }
): Promise<RerankResult<T>> {
  const assertRequest = (): void => {
    owner.signal?.throwIfAborted()
    owner.assertCurrent()
  }
  const unavailable = (reasonCode: string) => rerankerUnavailable(candidates, reasonCode)
  assertRequest()
  const lease = owner.lease
  if (!lease) return unavailable('RERANKER_NOT_CONFIGURED')
  if (!candidates.length) return unavailable('RERANKER_NO_CANDIDATES')
  const profile = profileSchema.safeParse(lease.profile),
    calibration = rerankerCalibrationSchema.safeParse(lease.calibration)
  if (!profile.success || !calibration.success || calibration.data.profileHash !== rerankerDigest(profile.data))
    return unavailable('RERANKER_CALIBRATION_INVALID')
  const profileHash = rerankerDigest(profile.data),
    calibrationHash = rerankerDigest(calibration.data)
  if (
    candidates.length > 512 ||
    Buffer.byteLength(query) + candidates.reduce((sum, item) => sum + Buffer.byteLength(item.value.text), 0) > 16 * 1024 * 1024
  )
    return unavailable('RERANKER_INPUT_OVER_BUDGET')
  let documents: RerankInput['documents']
  try {
    documents = Object.freeze(
      candidates.map(({ key, value }) => Object.freeze({ key, text: rerankText(value, profile.data.serializationVersion) }))
    )
  } catch {
    return unavailable('RERANKER_INPUT_INVALID')
  }
  const payload = {
    protocol: profile.data.serializationVersion,
    profileHash,
    calibrationHash,
    query,
    documents
  }
  const input = Object.freeze({ ...payload, inputHash: rerankerDigest(payload) }),
    keys = input.documents.map((doc) => doc.key)
  const remaining = Math.floor(Math.min(30_000, owner.deadline === undefined ? Infinity : owner.deadline - performance.now()))
  if (remaining < 1) return unavailable('RERANKER_TIMEOUT')
  const timeout = AbortSignal.timeout(remaining),
    signal = owner.signal ? AbortSignal.any([owner.signal, timeout]) : timeout,
    deadline = performance.now() + remaining
  const check = (): void => {
    assertRequest()
    if (!owner.authorize()) throw new RerankerUnavailable('RERANKER_AUTHORIZATION_DENIED')
    if (timeout.aborted || performance.now() >= deadline) throw new RerankerUnavailable('RERANKER_TIMEOUT')
    if (rerankerDigest(lease.profile) !== profileHash || rerankerDigest(lease.calibration) !== calibrationHash)
      throw new RerankerUnavailable('RERANKER_PROFILE_CHANGED')
    lease.assertCurrent()
  }
  try {
    check()
    const measured = countsSchema.safeParse(await lease.count(input, signal))
    check()
    if (
      !measured.success ||
      measured.data.inputHash !== input.inputHash ||
      !completeKeys(
        measured.data.counts.map((row) => row.key),
        keys
      )
    )
      return unavailable('RERANKER_BUDGET_UNVERIFIABLE')
    if (measured.data.counts.some((row) => row.tokens > profile.data.maxInputTokens)) return unavailable('RERANKER_INPUT_OVER_BUDGET')
    const response = scoresSchema.safeParse(await lease.score(input, signal))
    check()
    if (
      !response.success ||
      response.data.inputHash !== input.inputHash ||
      response.data.profileHash !== profileHash ||
      response.data.calibrationHash !== calibrationHash ||
      !completeKeys(
        response.data.scores.map((row) => row.key),
        keys
      )
    )
      return unavailable('RERANKER_RESPONSE_INVALID')
    const scores = new Map(response.data.scores.map((row) => [row.key, row.rawScore])),
      rawScores: { key: string; rawScore: number; rankScore: number }[] = []
    const ranked = candidates.map((candidate) => {
      const rawScore = scores.get(candidate.key)!,
        rankScore = calibrated(rawScore, calibration.data.points),
        prior = candidate.prior ?? 1
      if (!Number.isFinite(prior) || prior < 0 || !Number.isFinite(rankScore * prior))
        throw new RerankerUnavailable('RERANKER_PRIOR_INVALID')
      rawScores.push({ key: candidate.key, rawScore, rankScore })
      const score = rankScore * prior
      return { ...candidate, score, value: { ...candidate.value, score } }
    })
    check()
    return {
      status: { state: 'available', profileId: profile.data.id, profileVersion: profile.data.version, profileHash, calibrationHash },
      candidates: ranked,
      rawScores
    }
  } catch (error) {
    // Revocation/cancellation of the original reader always propagates. Only
    // component/configuration failures fall back to the original ranking.
    assertRequest()
    if (!owner.authorize()) return unavailable('RERANKER_AUTHORIZATION_DENIED')
    return unavailable(error instanceof RerankerUnavailable ? error.message : timeout.aborted ? 'RERANKER_TIMEOUT' : 'RERANKER_UNAVAILABLE')
  }
}
