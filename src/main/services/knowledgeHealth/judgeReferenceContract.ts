import { z } from 'zod'
import { IndependentMediaReferenceSchema, INDEPENDENT_MEDIA_REFERENCE_LIMITS } from '@shared/knowledgeIndependentMediaReference'
import {
  DomainIdSchema,
  EvidenceRefSchema,
  NativeCellMetadataSchema,
  Sha256Schema,
  SourceRefSchema,
  SourceSpanRefSchema,
  sameSource
} from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import type { Q0JudgeCitation, Q0JudgeReference } from './judgeProtocol'
import { hashFrozenEvaluation } from './evaluationHash'

export const INDEPENDENT_JUDGE_INPUT_CONTRACT = 'independent-original-context-v2' as const
export const INDEPENDENT_TABLE_CONTEXT_CONTRACT = 'independent-table-context-v1' as const
export const JUDGE_TABLE_CONTEXT_LIMITS = { bytes: 8 * 1024 * 1024, anchors: 100_000 } as const
export const JudgeOriginalIdentitySchema = z.strictObject({ rootRef: SourceRefSchema, originalHash: Sha256Schema })

/** The original reader checks the WAV duration before issuing its listening receipt.
 * Rebind that receipt to the frozen reference before using its speech coverage. */
export function verifiedSpeechReferences(references: readonly Q0JudgeReference[]) {
  return references.flatMap((reference) => {
    if (
      reference.coverage !== 'excerpt' ||
      !reference.original ||
      reference.text.length > INDEPENDENT_MEDIA_REFERENCE_LIMITS.payloadBytes + 128 ||
      !reference.text.includes('"independent-human-media-reference-v1"')
    )
      return []
    let value: unknown
    try {
      value = JSON.parse(reference.text)
    } catch {
      return []
    }
    const receipt = IndependentMediaReferenceSchema.safeParse(value)
    if (!receipt.success) return []
    const { referenceHash, ...body } = receipt.data
    if (
      !sameSource(body.ref, reference.original.rootRef) ||
      body.originalHash !== reference.original.originalHash ||
      referenceHash !== reference.referenceSha256 ||
      payloadHash(JSON.stringify(body)) !== referenceHash ||
      payloadHash(body.transcript) !== body.transcriptHash
    )
      return []
    return [{ referenceId: reference.id, range: body.range, spokenContent: 'complete' as const, transcript: body.transcript }]
  })
}
export type JudgeOriginalIdentity = z.infer<typeof JudgeOriginalIdentitySchema>
const common = {
  citationNo: z.number().int().positive().safe(),
  support: z.literal('unassessed'),
  reportedLocator: z.string().nullable(),
  locatorValidation: z.literal('unverified')
} as const
export const JudgeCitationBindingSchema = z.discriminatedUnion('state', [
  z.strictObject({
    ...common,
    state: z.literal('mapped'),
    original: JudgeOriginalIdentitySchema,
    referenceIds: z.array(z.string().min(1)).min(1)
  }),
  z.strictObject({
    ...common,
    state: z.literal('unavailable'),
    referenceIds: z.array(z.string()).length(0),
    reasonCode: z.enum(['CITATION_RECORD_MISSING', 'REFERENCE_ORIGINAL_UNAVAILABLE', 'ORIGINAL_IDENTITY_AMBIGUOUS'])
  })
])

/** This maps identifier namespaces only. The real Main reader owns original
 * identity/currentness; source equality never establishes locator or claim support. */
export function judgeCitationBindings(input: {
  answer: string
  citations: readonly Q0JudgeCitation[]
  references: readonly Q0JudgeReference[]
  bindings: Record<string, string>
}) {
  const citations = new Map<number, Q0JudgeCitation>(),
    ids = new Set<string>()
  for (const citation of input.citations) {
    if (!Number.isSafeInteger(citation.n) || citation.n <= 0 || citations.has(citation.n))
      throw new Error('EVALUATION_JUDGE_CITATION_IDENTITY_CHANGED')
    citations.set(citation.n, citation)
  }
  const references = input.references.map((reference) => {
    if (!reference.id || ids.has(reference.id)) throw new Error('EVALUATION_JUDGE_REFERENCE_IDENTITY_CHANGED')
    ids.add(reference.id)
    const original = reference.original && JudgeOriginalIdentitySchema.parse(reference.original)
    if (
      original &&
      (!Object.hasOwn(input.bindings, reference.sourceId) || input.bindings[reference.sourceId] !== original.rootRef.entityId)
    )
      throw new Error('EVALUATION_JUDGE_REFERENCE_BINDING_CHANGED')
    return { ...reference, original }
  })
  // Same literal numbering syntax as the message ledger. A missing record stays
  // explicit; it is not silently assigned to the first independent reference.
  const mentioned = [...input.answer.matchAll(/[[［](\d+)[\]］]/gu)]
    .map((match) => Number(match[1]))
    .filter((n) => Number.isSafeInteger(n) && n > 0)
  return [...new Set([...mentioned, ...citations.keys()])]
    .sort((a, b) => a - b)
    .map((citationNo) => {
      const citation = citations.get(citationNo),
        common = {
          citationNo,
          support: 'unassessed' as const,
          reportedLocator: citation?.locator ?? null,
          locatorValidation: 'unverified' as const
        }
      const matches = citation
        ? references.filter(
            (reference) =>
              reference.original?.rootRef.entityType === citation.parentType && reference.original.rootRef.entityId === citation.parentId
          )
        : []
      const originals = new Set(matches.map((reference) => hashFrozenEvaluation(reference.original)))
      if (!citation || !matches.length || originals.size !== 1)
        return JudgeCitationBindingSchema.parse({
          ...common,
          state: 'unavailable',
          referenceIds: [],
          reasonCode: !citation
            ? 'CITATION_RECORD_MISSING'
            : matches.length
              ? 'ORIGINAL_IDENTITY_AMBIGUOUS'
              : 'REFERENCE_ORIGINAL_UNAVAILABLE'
        })
      return JudgeCitationBindingSchema.parse({
        ...common,
        state: 'mapped',
        original: matches[0].original,
        referenceIds: matches.map((reference) => reference.id)
      })
    })
}

/** Existing immutable definition hashes bind this input interpretation as well
 * as the isolated prompt/parser. Older catalog identities cannot acquire it. */
export const INDEPENDENT_JUDGE_INPUT_CONTRACT_HASH = hashFrozenEvaluation({
  inputContract: INDEPENDENT_JUDGE_INPUT_CONTRACT,
  tableContextContract: INDEPENDENT_TABLE_CONTEXT_CONTRACT,
  tableContextLimits: JUDGE_TABLE_CONTEXT_LIMITS,
  originalIdentity: z.toJSONSchema(JudgeOriginalIdentitySchema),
  citationBinding: z.toJSONSchema(JudgeCitationBindingSchema)
})

// Reuse only independently captured original text. Missing historical
// bindings or partially delivered bodies cannot establish a whole passage.
const retainedCitation = z.object({
  n: z.number().int().positive(),
  parentType: z.literal('source'),
  parentId: z.string(),
  evidence: z.object({ versionId: DomainIdSchema, nativeRefs: z.array(SourceSpanRefSchema) }),
  binding: z.object({
    state: z.literal('sent'),
    evidenceRef: EvidenceRefSchema,
    originalTextHash: Sha256Schema,
    snapshotState: z.literal('available'),
    attempts: z.array(z.object({ attemptId: DomainIdSchema, step: z.number().int().nonnegative().nullish() })).min(1)
  })
})
export const JUDGE_CITED_TEXT_MAX_CODEPOINTS = 16_384

const nativeRecord = retainedCitation.extend({ snippet: z.string() })
export const JUDGE_NATIVE_CHECK_MAX_BYTES = 16_384
const sheetLocation = z.object({
  kind: z.literal('sheet'),
  sheetId: z.string(),
  sheetName: z.string(),
  region: z.string(),
  rowStart: z.number().int().positive(),
  rowEnd: z.number().int().positive(),
  columnStart: z.number().int().positive(),
  columnEnd: z.number().int().positive()
})
const sheetCell = z.object({
  location: sheetLocation.extend({ validationStatus: z.literal('verified'), precision: z.enum(['unit', 'exact']) }),
  cell: NativeCellMetadataSchema,
  issues: z.array(z.string()).max(0).optional(),
  unavailable: z.null().optional()
})
type OriginalCell = z.infer<typeof sheetCell>
function originalCells(reference: Q0JudgeReference, originalHash: string) {
  const cells = new Map<string, OriginalCell | null>()
  if (Buffer.byteLength(reference.text) > JUDGE_TABLE_CONTEXT_LIMITS.bytes) return cells
  try {
    const body = JSON.parse(reference.text)
    if (
      body.sourceHash !== originalHash ||
      body.coverage !== 'native_text_extraction_only' ||
      !Array.isArray(body.nodes) ||
      body.nodes.length > JUDGE_TABLE_CONTEXT_LIMITS.anchors
    )
      return cells
    for (const node of body.nodes) {
      const located = sheetLocation.safeParse(node?.location)
      if (!located.success) continue
      const location = located.data
      if (location.rowStart !== location.rowEnd || location.columnStart !== location.columnEnd) continue
      const key = JSON.stringify([location.sheetId, location.sheetName, location.region, location.rowStart, location.columnStart])
      const parsed = sheetCell.safeParse(node)
      // A second record at the same address makes the lookup ambiguous even if one record is unavailable.
      cells.set(key, !cells.has(key) && parsed.success && parsed.data.cell.address === location.region ? parsed.data : null)
    }
  } catch {
    /* Historical text-only references have no independently parsed cells. */
  }
  return cells
}

/** An accepted transcript describes what the answerer saw. Only the independent
 * reference supplies original facts. A single-cell lookup requires both locators. */
export function nativeCitationChecks(
  records: unknown,
  bindings: ReturnType<typeof judgeCitationBindings>,
  references: readonly Q0JudgeReference[]
) {
  const facts: {
    n: number
    referenceId: string
    evidence:
      | { kind: 'transcript'; startMs: number; endMs: number; sentText: string }
      | { kind: 'sheet'; sheet: string; cell: OriginalCell['cell'] }
  }[] = []
  if (!Array.isArray(records)) return facts
  const byNo = new Map(bindings.map((b) => [b.citationNo, b]))
  const byId = new Map(references.map((r) => [r.id, r]))
  const cellIndexes = new Map<string, ReturnType<typeof originalCells>>()
  let remaining = JUDGE_NATIVE_CHECK_MAX_BYTES - 2
  for (const record of records) {
    const parsed = nativeRecord.safeParse(record)
    if (!parsed.success) continue
    const { n, parentId, binding, evidence, snippet } = parsed.data
    const mapped = byNo.get(n)
    if (
      mapped?.state !== 'mapped' ||
      parentId !== mapped.original.rootRef.entityId ||
      mapped.referenceIds.length !== 1 ||
      binding.evidenceRef.type !== 'evidence' ||
      binding.originalTextHash !== binding.evidenceRef.contentHash
    )
      continue
    const reference = byId.get(mapped.referenceIds[0])
    if (!reference || evidence.nativeRefs.length !== 1) continue
    const [span] = evidence.nativeRefs
    if (
      span.revisionId !== evidence.versionId ||
      !sameSource(span.rootRef, mapped.original.rootRef) ||
      span.sourceSnapshotHash !== mapped.original.originalHash ||
      span.location.validationStatus !== 'verified' ||
      !['exact', 'unit'].includes(span.location.precision)
    )
      continue
    const loc = span.location
    let fact: (typeof facts)[number] | undefined
    if (
      loc.kind === 'media' &&
      !loc.region &&
      loc.endMs > loc.startMs &&
      snippet.length <= 4096 &&
      payloadHash(snippet) === binding.originalTextHash
    ) {
      fact = { n, referenceId: reference.id, evidence: { kind: 'transcript', startMs: loc.startMs, endMs: loc.endMs, sentText: snippet } }
    } else if (loc.kind === 'sheet' && loc.rowStart === loc.rowEnd && loc.columnStart === loc.columnEnd) {
      let index = cellIndexes.get(reference.id)
      if (!index) {
        index = originalCells(reference, mapped.original.originalHash)
        cellIndexes.set(reference.id, index)
      }
      const original = index.get(JSON.stringify([loc.sheetId, loc.sheetName, loc.region, loc.rowStart, loc.columnStart]))
      if (original && JSON.stringify(original.cell).length <= 4096)
        fact = { n, referenceId: reference.id, evidence: { kind: 'sheet', sheet: loc.sheetName, cell: original.cell } }
    }
    if (fact) {
      const bytes = Buffer.byteLength(JSON.stringify(fact)) + (facts.length ? 1 : 0)
      if (bytes > remaining) continue
      remaining -= bytes
      facts.push(fact)
    }
  }
  return facts
}

export function verifiedCitedPassages(
  records: unknown,
  bindings: ReturnType<typeof judgeCitationBindings>,
  references: readonly Q0JudgeReference[]
) {
  const passages: { citationNo: number; referenceId: string; start: number; end: number; text: string; suppliedAtInitialStep?: true }[] = []
  if (!Array.isArray(records)) return passages
  const byNumber = new Map(bindings.map((binding) => [binding.citationNo, binding]))
  const byId = new Map(references.map((reference) => [reference.id, reference]))
  const decoded = new Map<string, string[]>()
  let remaining = JUDGE_CITED_TEXT_MAX_CODEPOINTS
  for (const record of records) {
    const parsed = retainedCitation.safeParse(record)
    if (!parsed.success) continue
    const { n, parentId, evidence, binding } = parsed.data
    if (binding.evidenceRef.type !== 'evidence' || binding.evidenceRef.contentHash !== binding.originalTextHash) continue
    const mapped = byNumber.get(n)
    if (mapped?.state !== 'mapped' || mapped.original.rootRef.entityType !== 'source' || mapped.original.rootRef.entityId !== parentId)
      continue
    const reference = mapped.referenceIds
      .map((id) => byId.get(id))
      .find(
        (ref) =>
          ref?.coverage === 'full_body' && ref.start === 0 && ref.end !== undefined && ref.referenceSha256 === mapped.original.originalHash
      )
    if (!reference || reference.end === undefined) continue
    for (const span of evidence.nativeRefs) {
      const loc = span.location
      if (
        span.revisionId !== evidence.versionId ||
        span.sourceSnapshotHash !== mapped.original.originalHash ||
        !sameSource(span.rootRef, mapped.original.rootRef) ||
        loc.kind !== 'text' ||
        loc.unitId ||
        loc.precision !== 'exact' ||
        loc.validationStatus !== 'verified' ||
        loc.end <= loc.start ||
        loc.end - loc.start > remaining ||
        loc.end > reference.end
      )
        continue
      let text: string
      if (reference.text.length === reference.end) {
        text = reference.text.slice(loc.start, loc.end)
      } else {
        let chars = decoded.get(reference.referenceSha256)
        if (!chars) {
          chars = [...reference.text]
          decoded.set(reference.referenceSha256, chars)
        }
        if (chars.length !== reference.end) continue
        text = chars.slice(loc.start, loc.end).join('')
      }
      if (payloadHash(text) !== binding.originalTextHash) continue
      passages.push({
        citationNo: n,
        referenceId: reference.id,
        start: loc.start,
        end: loc.end,
        text,
        ...(binding.attempts.some((attempt) => attempt.step === 0) ? { suppliedAtInitialStep: true as const } : {})
      })
      remaining -= loc.end - loc.start
      break
    }
    if (!remaining) break
  }
  return passages
}
