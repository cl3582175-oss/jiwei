import { createHash } from 'node:crypto'
import {
  SourceIRSchema,
  SemanticUnitSchema,
  RetrievalProjectionSchema,
  type SourceIR,
  type SemanticUnit,
  type SourceSpanRef,
  type SourceLocation,
  type RetrievalProjection
} from '../../src/shared/ragCore'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { coverageMeasurement } from '../../src/main/services/knowledgeHealth/coverage'
import { createSourceTextMap } from '../../src/main/lib/sourceSpans'
import { verifyOriginalOccurrences, type OriginalOccurrenceVerification } from './ragOriginalOccurrences'
import type { ChatMessage } from '../../src/shared/types'
import {
  semanticReport,
  type SemanticCorpus,
  type SemanticFact,
  type SemanticObservation,
  type SemanticDimension,
  type SemanticStatus
} from './ragSemanticCorpus'

/** Legacy preview completion is not consumer completion: requestIndex awaits
 * local model readiness before enqueueing the ordinary semantic producer. A
 * stale attempt may also be followed by a distinct current-input attempt. */
export function semanticSourceExecutionState(
  attempts: readonly { kind: string; status: string; error: string | null; createdAt: number }[],
  hasCurrentActiveRevision: boolean
): 'waiting' | 'ready' | 'terminal' {
  if (attempts.some((attempt) => ['queued', 'running', 'paused'].includes(attempt.status))) return 'waiting'
  if (hasCurrentActiveRevision) return 'ready'
  const latest = attempts.filter((attempt) => attempt.kind === 'ingest.project').sort((a, b) => b.createdAt - a.createdAt)[0]
  if (!latest || ['STALE_INPUT', 'ACTIVE_CAS_CONFLICT'].includes(latest.error ?? '')) return 'waiting'
  return 'terminal'
}

export function semanticAnswerStatus(
  answer: ChatMessage['status'],
  judgement: ChatMessage['status'],
  score: { correct: number; complete: number } | null
): { status: SemanticStatus; reasonCode: string } {
  if (answer !== 'done') return { status: 'failed', reasonCode: 'ACTUAL_ANSWER_FAILED' }
  if (judgement !== 'done') return { status: 'failed', reasonCode: 'ACTUAL_JUDGE_FAILED' }
  if (!score) return { status: 'unscored', reasonCode: 'JUDGEMENT_UNSCORED' }
  return { status: score.correct === 2 && score.complete === 2 ? 'passed' : 'failed', reasonCode: 'REAL_JUDGE_RESULT' }
}

export type SemanticSnapshot = {
  revisionId: string
  dependencyHashes?: SemanticObservation['dependencyHashes']
  sourceIR: SourceIR
  units: SemanticUnit[]
  unitTexts: { unitId: string; text: string | null }[]
  texts: { span: SourceSpanRef; text: string }[]
  projections: RetrievalProjection[]
  physical: null | {
    manifestId: string
    revisionId: string
    profileId: string
    compatibilityEpoch: string
    dimension: number
    maxInputTokens: number | null
    readyProjectionIds: string[]
    vectorErrors: string[]
  }
  wire: { tokens: { hash: string; count: number }[]; embeddings: { hash: string; text: string; status: number; dimensions: number[] }[] }
}

function verifiedEncodingInput(projection: RetrievalProjection, snapshot: SemanticSnapshot) {
  const physical = snapshot.physical,
    wire = snapshot.wire.embeddings.find(
      (row) =>
        row.hash === projection.actualInputHash &&
        row.status === 200 &&
        row.dimensions.length > 0 &&
        row.dimensions.every((dimension) => dimension === physical?.dimension)
    ),
    counted = snapshot.wire.tokens.find((row) => row.hash === projection.actualInputHash)
  return physical &&
    physical.maxInputTokens !== null &&
    wire &&
    counted &&
    createHash('sha256').update(wire.text).digest('hex') === projection.actualInputHash &&
    projection.profileId === physical.profileId &&
    projection.tokenMeasurement.state === 'exact' &&
    projection.tokenMeasurement.tokens === counted.count &&
    counted.count <= physical.maxInputTokens
    ? wire
    : null
}

/** Negative, field-specific evidence only. Literal presence in a title, another
 * cell or an untyped context cannot certify a formula's native-field binding.
 * The whole encoding cell is deliberately never upgraded by this diagnostic. */
function formulaInputEvidence(
  source: SemanticCorpus['sources'][number],
  facts: SemanticFact[],
  snapshot: SemanticSnapshot,
  original: OriginalOccurrenceVerification
) {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex'),
    report = {
      version: 'xlsx-formula-input-v1' as const,
      scope: 'original-formula-literals' as const,
      status: 'unproved' as 'unproved' | 'not_applicable' | 'not_encoded',
      reasonCode: 'INDEPENDENT_CELL_ORIGINAL_UNVERIFIED',
      originalHash: source.originalHash,
      originalProofHash: digest(JSON.stringify(original)),
      physical: snapshot.physical
        ? {
            manifestId: snapshot.physical.manifestId,
            revisionId: snapshot.physical.revisionId,
            profileId: snapshot.physical.profileId,
            compatibilityEpoch: snapshot.physical.compatibilityEpoch
          }
        : null,
      inputs: [] as { actualInputHash: string; sourceSpansHash: string; contextRefsHash: string }[],
      facts: [] as {
        factId: string
        cellIdentityHash: string
        nativeFieldsHash: string
        goldFieldsHash: string
        formulaHash: string
        status: 'literal_absent' | 'unbound_literal_occurrence'
      }[]
    },
    formulas = facts.filter((fact) => typeof fact.cell?.formula === 'string' && !!fact.cell.formula)
  if (source.format !== 'xlsx' || !formulas.length)
    return { ...report, status: 'not_applicable' as const, reasonCode: 'NO_FROZEN_XLSX_FORMULA_FACTS' }
  if (original.status !== 'passed' || original.scope !== 'xlsx-cell-occurrences') return report
  const physical = snapshot.physical,
    selected = new Set(physical?.readyProjectionIds),
    projections = snapshot.projections.filter((projection) => selected.has(projection.projectionId))
  report.reasonCode = 'ACTUAL_INPUT_WITNESS_INCOMPLETE'
  if (
    !physical ||
    physical.revisionId !== snapshot.revisionId ||
    physical.vectorErrors.length ||
    !selected.size ||
    selected.size !== physical.readyProjectionIds.length ||
    projections.length !== selected.size ||
    projections.length !== snapshot.projections.length
  )
    return report
  const inputs = projections.map((projection) => verifiedEncodingInput(projection, snapshot))
  if (inputs.some((input) => input === null)) return report
  // Recheck the actual source/context references as well as the whole input
  // hash. A foreign or unavailable reference is not a field-absence proof.
  const sourceMap = createSourceTextMap(snapshot.sourceIR)
  try {
    for (const [index, projection] of projections.entries())
      for (const span of [...projection.orderedSourceSpans, ...projection.contextRefs]) {
        const text = sourceMap.resolve(span).text
        if (text && !normalize(inputs[index]!.text).includes(normalize(text))) return report
      }
  } catch {
    return { ...report, reasonCode: 'ACTUAL_NATIVE_INPUT_BINDING_UNVERIFIED' }
  }
  for (const fact of formulas) {
    const cells = snapshot.sourceIR.nodes.filter(
      (node) =>
        node.cell?.address === fact.cell!.address &&
        node.nativeRefs.some((span) => atLocation(span.location, { ...fact.location, region: undefined })) &&
        Object.entries(fact.cell!).every(([key, value]) => node.cell![key as keyof typeof node.cell] === value)
    )
    if (cells.length !== 1) return { ...report, reasonCode: 'FROZEN_CELL_FACT_NOT_PRESERVED', facts: [] }
    report.facts.push({
      factId: fact.id,
      cellIdentityHash: digest(JSON.stringify(cells[0].nativeRefs)),
      nativeFieldsHash: digest(JSON.stringify(cells[0].cell)),
      goldFieldsHash: digest(JSON.stringify(fact.cell)),
      formulaHash: digest(fact.cell!.formula!),
      status: inputs.some((input) => input!.text.includes(fact.cell!.formula!)) ? 'unbound_literal_occurrence' : 'literal_absent'
    })
  }
  report.inputs = projections.map((projection) => ({
    actualInputHash: projection.actualInputHash,
    sourceSpansHash: digest(JSON.stringify(projection.orderedSourceSpans)),
    contextRefsHash: digest(JSON.stringify(projection.contextRefs))
  }))
  const absent = report.facts.some((fact) => fact.status === 'literal_absent')
  return {
    ...report,
    status: absent ? ('not_encoded' as const) : ('unproved' as const),
    reasonCode: absent ? 'ORIGINAL_FORMULA_LITERAL_ABSENT_FROM_MODEL_INPUTS' : 'FORMULA_LITERAL_HAS_NO_NATIVE_FIELD_BINDING'
  }
}

export async function analyseSemanticOriginalSnapshot(corpus: SemanticCorpus, caseId: string, snapshot: SemanticSnapshot) {
  const observations = analyseSemanticSnapshot(corpus, caseId, snapshot),
    item = corpus.cases.find((item) => item.id === caseId)!,
    source = corpus.sources.find((source) => source.key === item.sourceKey)!,
    originalVerification = await verifyOriginalOccurrences(source, snapshot.sourceIR),
    coverage = observations.find((row) => row.dimension === 'coverage')
  if (coverage && coverage.status !== 'invalidated') {
    coverage.witnesses.push('original-scope:' + originalVerification.scope + ':' + originalVerification.candidateHash)
    if (originalVerification.status === 'failed' || originalVerification.status === 'invalidated') {
      coverage.status = originalVerification.status
      coverage.reasonCode = originalVerification.reasonCode
    }
  }
  const cellMetadataEncoding = formulaInputEvidence(source, item.gold.facts, snapshot, originalVerification),
    encoding = observations.find((row) => row.dimension === 'encoding')
  if (encoding && cellMetadataEncoding.status !== 'not_applicable')
    encoding.witnesses.push('cell-metadata-input:' + JSON.stringify(cellMetadataEncoding))
  return { observations, originalVerification, cellMetadataEncoding }
}
const normalize = (text: string) => text.replace(/\r\n?/g, '\n')
export const SEMANTIC_ANALYSIS_VERSION = 'q3-original-facts-v2'
const smallCardinals = new Map(
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
    .split(' ')
    .map((word, index) => [word, index])
)
const tensCardinals = new Map(
  'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((word, index) => [word, (index + 2) * 10])
)
const numberWords = new Set([
  ...smallCardinals.keys(),
  ...tensCardinals.keys(),
  'hundred',
  'thousand',
  'million',
  'billion',
  'trillion',
  'and',
  'point',
  'minus',
  'negative'
])
const integerLiteral = (token: string) => (/^[+-]?(?:0|[1-9]\d*)$/.test(token) ? BigInt(token).toString() : null)
const numericToken = (token: string) => /^[+-]?\d+(?:[.,]\d+)*$/.test(token)

function spokenInteger(input: readonly string[]): string | null {
  const tokens = [...input]
  const negative = ['minus', 'negative'].includes(tokens[0])
  if (negative) tokens.shift()
  if (tokens.length === 1) {
    const literal = integerLiteral(tokens[0])
    if (literal !== null) return negative ? (/^\d+$/.test(tokens[0]) ? (-BigInt(literal)).toString() : null) : literal
  }
  const under100 = (parts: readonly string[]): number | null => {
    if (parts.length === 1) return smallCardinals.get(parts[0]) ?? tensCardinals.get(parts[0]) ?? null
    if (parts.length === 2 && tensCardinals.has(parts[0])) {
      const tail = smallCardinals.get(parts[1])
      if (tail !== undefined && tail > 0 && tail < 10) return tensCardinals.get(parts[0])! + tail
    }
    return null
  }
  let value = under100(tokens)
  if (value === null && tokens[1] === 'hundred') {
    const head = smallCardinals.get(tokens[0])
    if (head !== undefined && head > 0 && head < 10) {
      const rest = tokens.slice(tokens[2] === 'and' ? 3 : 2),
        tail = rest.length ? under100(rest) : 0
      if (tail !== null) value = head * 100 + tail
    }
  }
  // Unsupported scales, decimals and malformed groups remain literal; never
  // match an integer buried inside a larger or contradictory spoken quantity.
  return value === null ? null : String(negative ? -value : value)
}

function speechTokens(text: string): string[] {
  const tokens =
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/(?<=\p{L})-(?=\p{L})/gu, ' ')
      .match(/[+-]?\d+(?:[.,]\d+)*[\p{L}\p{N}_]*|[\p{L}_][\p{L}\p{N}_]*/gu) ?? []
  const result: string[] = []
  for (let index = 0; index < tokens.length;) {
    if (!numberWords.has(tokens[index]) && !numericToken(tokens[index])) {
      result.push(tokens[index++])
      continue
    }
    let end = index + 1
    while (end < tokens.length && (numberWords.has(tokens[end]) || numericToken(tokens[end]))) end++
    while (end > index && tokens[end - 1] === 'and') end--
    if (end === index) {
      result.push(tokens[index++])
      continue
    }
    const group = tokens.slice(index, end),
      value = spokenInteger(group)
    result.push(...(value === null ? group : ['#' + value]))
    index = end
  }
  return result
}

/** Speech has no source spelling/capitalization. This opt-in rule accepts only
 * equal English integer values (0..999 words), case and punctuation. It does
 * not repair recognition words, evaluate arithmetic or normalize written IDs. */
export function semanticFactIncludes(body: string, phrase: string, fact: SemanticFact): boolean {
  if (fact.textMatching !== 'en-speech-cardinal-case-v1') return normalize(body).includes(normalize(phrase))
  if (fact.location.kind !== 'media') throw new Error('SEMANTIC_MATCH_POLICY_INAPPLICABLE')
  const actual = speechTokens(body),
    expected = speechTokens(phrase)
  return expected.length > 0 && actual.some((_, index) => expected.every((word, offset) => actual[index + offset] === word))
}
function a1(value: string): [number, number, number, number] | null {
  const match = /^([A-Z]+)([1-9]\d*)(?::([A-Z]+)([1-9]\d*))?$/.exec(value)
  if (!match) return null
  const column = (value: string) => [...value].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0)
  return [column(match[1]), Number(match[2]), column(match[3] ?? match[1]), Number(match[4] ?? match[2])]
}
function atLocation(actual: SourceLocation, expected: SemanticFact['location']) {
  if (actual.kind !== expected.kind || actual.validationStatus !== 'verified' || !['exact', 'unit'].includes(actual.precision)) return false
  if (
    expected.page !== undefined &&
    (actual.kind !== 'page' || expected.page < actual.page || expected.page > (actual.pageEnd ?? actual.page))
  )
    return false
  if (expected.slide !== undefined && (actual.kind !== 'slide' || actual.slide !== expected.slide)) return false
  if (expected.blockId !== undefined && (!('blockId' in actual) || actual.blockId !== expected.blockId)) return false
  if (expected.fieldPath && (actual.kind !== 'field' || JSON.stringify(actual.fieldPath) !== JSON.stringify(expected.fieldPath)))
    return false
  if (expected.sheetName !== undefined && (actual.kind !== 'sheet' || actual.sheetName !== expected.sheetName)) return false
  if (expected.region !== undefined) {
    const range = a1(expected.region)
    if (
      !range ||
      actual.kind !== 'sheet' ||
      actual.columnStart < range[0] ||
      actual.rowStart < range[1] ||
      actual.columnEnd > range[2] ||
      actual.rowEnd > range[3]
    )
      return false
  }
  return true
}

/** Literal original assertions are compared with actual logical bodies and
 * source positions. They are never rebuilt from the candidate's chunk IDs. */
export function analyseSemanticSnapshot(corpus: SemanticCorpus, caseId: string, snapshot: SemanticSnapshot): SemanticObservation[] {
  semanticReport(corpus, []) // Check the frozen gold/source/privacy identity.
  const item = corpus.cases.find((item) => item.id === caseId)
  if (!item) throw new Error('SEMANTIC_FOREIGN_CELL')
  const source = corpus.sources.find((source) => source.key === item.sourceKey)!,
    ir = SourceIRSchema.parse(snapshot.sourceIR),
    units = snapshot.units.map((unit) => SemanticUnitSchema.parse(unit)),
    projections = snapshot.projections.map((projection) => RetrievalProjectionSchema.parse(projection)),
    rows: SemanticObservation[] = [],
    witness = `revision:${snapshot.revisionId}:${ir.snapshotHash}`,
    add = (dimension: SemanticDimension, status: SemanticStatus, reasonCode: string, witnesses = [witness]) =>
      rows.push({
        caseId,
        dimension,
        status,
        reasonCode,
        originalHash: ir.snapshotHash,
        ...(snapshot.dependencyHashes ? { dependencyHashes: snapshot.dependencyHashes } : {}),
        basis: 'real_pipeline',
        witnesses
      })
  if (ir.snapshotHash !== source.originalHash) {
    for (const dimension of ['structure', 'coverage', 'location', 'encoding'] as const)
      add(dimension, 'invalidated', 'ORIGINAL_HASH_CHANGED')
    return rows
  }
  if (
    units.some((unit) => unit.revisionId !== snapshot.revisionId) ||
    projections.some((projection) => projection.revisionId !== snapshot.revisionId)
  )
    throw new Error('SEMANTIC_SNAPSHOT_MIXED_REVISION')
  const layout = createLogicalContentLayout(ir, units, snapshot.revisionId),
    texts = new Map(snapshot.unitTexts.map((item) => [item.unitId, item.text])),
    content = units.filter(
      (unit) => unit.enabled && unit.projectionRole !== 'navigation' && layout.owners.get(unit.unitId) === unit.unitId
    ),
    facts = item.gold.facts.map((fact) => {
      if (fact.cell) {
        const cells = ir.nodes.filter(
            (node) =>
              node.cell?.address === fact.cell!.address &&
              node.nativeRefs.some((span) => atLocation(span.location, { ...fact.location, region: undefined }))
          ),
          matching = cells.filter((node) =>
            Object.entries(fact.cell!).every(([key, value]) => node.cell![key as keyof typeof node.cell] === value)
          )
        return {
          fact,
          preserved: matching.length === 1,
          located: matching.length === 1,
          spans: matching.flatMap((node) => node.nativeRefs)
        }
      }
      const containing = content.filter((unit) => {
          const body = texts.get(unit.unitId)
          return (
            body !== null &&
            body !== undefined &&
            semanticFactIncludes(body, fact.quote, fact) &&
            fact.required.every((part) => semanticFactIncludes(body, part, fact))
          )
        }),
        shortest = Math.min(...containing.map((unit) => texts.get(unit.unitId)!.length)),
        matching = containing.filter((unit) => texts.get(unit.unitId)!.length === shortest),
        matchingSpans = new Set(
          matching.flatMap((unit) => [...unit.nativeRefs, ...unit.orderedSpans].map((span) => JSON.stringify([span.unitId, span.view])))
        ),
        native = snapshot.texts.filter(
          (value) =>
            semanticFactIncludes(value.text, fact.quote, fact) &&
            (!fact.view || value.span.view === fact.view) &&
            matchingSpans.has(JSON.stringify([value.span.unitId, value.span.view]))
        )
      return {
        fact,
        preserved: matching.length > 0,
        located: matching.length > 0 && native.some((value) => atLocation(value.span.location, fact.location)),
        spans: native.map((value) => value.span)
      }
    }),
    missing = facts.filter((fact) => !fact.preserved),
    capability = ir.capabilities.parse
  add('structure', missing.length ? 'failed' : 'passed', missing.length ? 'ORIGINAL_FACT_NOT_PRESERVED' : 'ORIGINAL_FACTS_PRESERVED')
  rows[rows.length - 1].capability = capability
  const inventory = ir.contentInventory,
    accounted = coverageMeasurement(inventory, [
      ...inventory.represented.spans,
      ...inventory.explicitlyExcluded.spans,
      ...inventory.unavailable.spans,
      ...inventory.unknown.spans
    ])
  if (missing.length) add('coverage', 'failed', 'ORIGINAL_FACT_NOT_PRESERVED')
  else if (accounted.value.state !== 'known' || accounted.denominator.state !== 'known')
    add('coverage', 'blocked', 'ORIGINAL_COVERAGE_UNVERIFIABLE')
  else
    add(
      'coverage',
      accounted.denominator.value > 0 && accounted.value.value === accounted.denominator.value ? 'passed' : 'failed',
      accounted.value.value === accounted.denominator.value && accounted.denominator.value > 0
        ? 'ALL_DECLARED_RANGES_ACCOUNTED'
        : 'ORIGINAL_COVERAGE_GAP'
    )
  add(
    'location',
    facts.every((fact) => fact.located) ? 'passed' : 'failed',
    facts.every((fact) => fact.located) ? 'ORIGINAL_LOCATIONS_VERIFIED' : 'ORIGINAL_LOCATION_NOT_VERIFIED'
  )
  const physical = snapshot.physical
  if (!physical || physical.revisionId !== snapshot.revisionId || !physical.readyProjectionIds.length)
    add('encoding', 'blocked', 'NO_SELECTED_VECTOR_MEMBERSHIP')
  else if (physical.vectorErrors.length) add('encoding', 'failed', 'PHYSICAL_VECTOR_INVALID')
  else if (physical.maxInputTokens === null) add('encoding', 'blocked', 'EMBEDDING_CAPACITY_UNKNOWN')
  else {
    const selected = new Set(physical.readyProjectionIds),
      encoded = projections.filter((projection) => selected.has(projection.projectionId)),
      unverifiable = encoded.some((projection) => !verifiedEncodingInput(projection, snapshot)),
      sourceMap = createSourceTextMap(ir),
      resolved = new Map<string, ReturnType<typeof sourceMap.resolve>>(),
      readSpan = (span: SourceSpanRef) => {
        const key = JSON.stringify(span)
        let value = resolved.get(key)
        if (!value) {
          value = sourceMap.resolve(span)
          resolved.set(key, value)
        }
        return value
      }
    let rangeUnknown = false,
      rangeMismatch = false
    for (const projection of encoded) {
      const wire = snapshot.wire.embeddings.find((row) => row.hash === projection.actualInputHash && row.status === 200)
      if (!wire) continue
      for (const span of [...projection.orderedSourceSpans, ...projection.contextRefs]) {
        try {
          const original = readSpan(span).text
          if (original && !normalize(wire.text).includes(normalize(original))) rangeMismatch = true
        } catch {
          rangeUnknown = true
        }
      }
    }
    const represented = facts.every(({ spans }) =>
      spans.some((span) => {
        try {
          const target = readSpan(span).span.textRange!,
            ranges = encoded
              .flatMap((projection) => [...projection.orderedSourceSpans, ...projection.contextRefs])
              .filter((part) => part.unitId === span.unitId && part.view === span.view)
              .map((part) => readSpan(part).span.textRange!)
              .sort((a, b) => a.start - b.start || a.end - b.end)
          let end = target.start
          for (const range of ranges) {
            if (range.start > end) return false
            end = Math.max(end, range.end)
            if (end >= target.end) return true
          }
          return false
        } catch {
          rangeUnknown = true
          return false
        }
      })
    )
    add(
      'encoding',
      unverifiable
        ? 'unscored'
        : rangeMismatch
          ? 'failed'
          : rangeUnknown
            ? 'unscored'
            : represented && encoded.length === projections.length && encoded.length === selected.size
              ? 'passed'
              : 'blocked',
      unverifiable
        ? 'ACTUAL_INPUT_WITNESS_INCOMPLETE'
        : rangeMismatch
          ? 'ACTUAL_INPUT_RANGE_MISMATCH'
          : rangeUnknown
            ? 'ACTUAL_INPUT_RANGE_UNVERIFIABLE'
            : represented && encoded.length === projections.length && encoded.length === selected.size
              ? 'COMPLETE_SELECTED_INPUTS_VERIFIED'
              : 'ORIGINAL_GOLD_RANGE_NOT_ENCODED',
      [
        witness,
        `physical:${physical.manifestId}:${physical.compatibilityEpoch}`,
        ...encoded.map((projection) => `input:${projection.actualInputHash}`)
      ]
    )
  }
  return rows
}
