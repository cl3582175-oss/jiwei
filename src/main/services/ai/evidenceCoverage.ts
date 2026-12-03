import { createHash } from 'node:crypto'
import type { QueryPlan } from '@shared/ragCore'
import type { SearchHit } from '@shared/types'
import type { AnswerModelCheck } from '@shared/answerEvidence'
import type { SourceIntegrity } from '../sourceIntegrity'
import { exactFacets, exactLexicalMatch, normalizeLexical } from '../../lib/lexical'
import { coverageRequirements } from './queryPlan'

export const RELEVANCE_THRESHOLD = 0.65
export function knowledgeRelevance(hits: readonly SearchHit[]) {
  const measured = hits.flatMap((hit) => (typeof hit.sim === 'number' && Number.isFinite(hit.sim) ? [hit.sim] : []))
  return {
    state: !hits.length
      ? ('none' as const)
      : !measured.length
        ? ('unknown' as const)
        : measured.some((sim) => sim >= RELEVANCE_THRESHOLD)
          ? ('strong' as const)
          : ('weak' as const),
    method: measured.length ? ('semantic_similarity' as const) : hits.length ? ('ranking_only' as const) : ('none' as const),
    measured: measured.length,
    maximum: measured.length ? Math.max(...measured) : null
  }
}
export interface AnswerSupport {
  state: 'not_generated' | 'unverified'
  citationState: 'not_generated' | 'linked' | 'missing' | 'invalid'
  accuracy: null
  invalidCitationNumbers: number[]
  reasonCodes: string[]
  modelCheck?: AnswerModelCheck
}
/** This is a deterministic linkage diagnostic, not semantic verification. A
 * real source/clickable citation must never be promoted to a correct answer. */
export function assessAnswerSupport(
  answer: string,
  hits: readonly SearchHit[],
  options: { suppliedNumbers?: readonly number[]; knownNumbers?: readonly number[] } = {}
): AnswerSupport {
  if (!answer.trim())
    return { state: 'not_generated', citationState: 'not_generated', accuracy: null, invalidCitationNumbers: [], reasonCodes: [] }
  const cited = [...new Set([...answer.matchAll(/[[［](\d+)[\]］]/gu)].map((match) => Number(match[1])))],
    invalid = cited.filter(
      (number) =>
        number < 1 ||
        (options.knownNumbers ? !options.knownNumbers.includes(number) : number > hits.length) ||
        (options.suppliedNumbers && !options.suppliedNumbers.includes(number))
    )
  return {
    state: 'unverified',
    citationState: invalid.length ? 'invalid' : cited.length ? 'linked' : 'missing',
    accuracy: null,
    invalidCitationNumbers: invalid,
    reasonCodes: ['SEMANTIC_ANSWER_SUPPORT_UNVERIFIED', ...(invalid.length ? ['CITATION_NOT_IN_SUPPLIED_EVIDENCE'] : [])]
  }
}
export interface FacetEvidenceCoverage {
  id: string
  state: 'covered' | 'partial' | 'unread' | 'unknown'
  requiredFields: string[]
  missingFields: string[]
  conflictingFields: string[]
  evidenceKeys: string[]
  reasonCodes: string[]
}
export interface EvidenceCoverageAssessment {
  version: 'evidence-coverage-v1'
  relevance: ReturnType<typeof knowledgeRelevance>
  facets: FacetEvidenceCoverage[]
  sources: readonly SourceIntegrity[]
  sourceCompleteness: 'full' | 'partial' | 'unread' | 'unknown'
  sufficiency: 'enough' | 'partial' | 'none'
  answerSupport: AnswerSupport
  reasonCodes: string[]
  suppliedEvidenceKeys: string[]
}
export type FieldEvidenceInput = Pick<SearchHit, 'parentType' | 'parentId' | 'ownerId' | 'evidence' | 'text'>
export function coverageEvidenceKey(hit: FieldEvidenceInput): string {
  return createHash('sha256')
    .update(JSON.stringify([hit.parentType, hit.parentId, hit.ownerId, hit.evidence ?? null, hit.text]))
    .digest('hex')
}

/** Shared literal witnesses for the existing coverage assessor and readonly
 * diagnostics. No title, rank, similarity or source-wide absence is evidence. */
export function inspectFacetFieldWitnesses<T extends FieldEvidenceInput>(
  plan: QueryPlan,
  requirement: ReturnType<typeof coverageRequirements>[number],
  hits: readonly T[]
) {
  const candidates = hits.filter((hit) => {
    if (requirement.identifiers.length) {
      const exact = new Set(exactFacets(hit.text).map((facet) => facet.normalized))
      return requirement.identifiers.some((identifier) => exact.has(identifier.normalized))
    }
    if (requirement.focus) {
      const entity = plan.entities.find((entity) => entity.original === requirement.focus)
      if (entity) return entity.candidates.some((root) => root.entityType === hit.parentType && root.entityId === hit.parentId)
      return normalizeLexical(hit.text).includes(normalizeLexical(requirement.focus))
    }
    return requirement.fields.length ? requirement.fields.some((field) => hit.text.includes(field)) : false
  })
  const objects = requirement.identifiers.length ? requirement.identifiers.map((identifier) => identifier.normalized) : [null]
  const fieldWitnesses = requirement.fields.map((field) => {
    const witnesses = objects.map((object) => {
      const values = new Map<string, T[]>()
      for (const hit of candidates) {
        const observed = !object
          ? fieldValues(hit.text, field)
          : hit.text
              .split(/[\n。;；]/u)
              .flatMap((clause) =>
                exactLexicalMatch(clause, object) && !exactFacets(clause).some((identifier) => identifier.normalized !== object)
                  ? fieldValues(clause, field)
                  : []
              )
        for (const value of observed) {
          const inputs = values.get(value) ?? []
          if (!inputs.includes(hit)) inputs.push(hit)
          values.set(value, inputs)
        }
      }
      return values
    })
    return { field, values: witnesses.map((values) => new Set(values.keys())), witnesses }
  })
  return { candidates, objects, fieldWitnesses }
}
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function fieldValues(text: string, label: string): string[] {
  return [...text.normalize('NFKC').matchAll(new RegExp(`${escape(label)}\\s*(?:[:：=]|为|是)\\s*([^\\n;；。]+)`, 'gu'))].flatMap(
    (match) => {
      const value = match[1].trim()
      return !value || /^(?:未知|不详|未(?:知|确定|注明|提供|读|读取|说明|给出)|待定|unknown|null|n\/?a|[-—?？]+)/iu.test(value)
        ? []
        : [normalizeLexical(value)]
    }
  )
}

/** A narrow, disclosed literal-field witness can establish that a source
 * supplies a requested value. Topic similarity, a bare header, title, query
 * membership and an unparsed semantic condition cannot establish this. */
export function assessEvidenceCoverage(
  plan: QueryPlan | null | undefined,
  hits: readonly SearchHit[],
  sources: readonly SourceIntegrity[] = []
): EvidenceCoverageAssessment {
  const relevance = knowledgeRelevance(hits)
  const facets = (plan ? coverageRequirements(plan) : []).map((requirement): FacetEvidenceCoverage => {
    const { candidates, fieldWitnesses } = inspectFacetFieldWitnesses(plan!, requirement, hits)
    const missingFields = fieldWitnesses.filter((witness) => witness.values.some((values) => !values.size)).map((witness) => witness.field)
    const conflictingFields = fieldWitnesses
      .filter((witness) => witness.values.some((values) => values.size > 1))
      .map((witness) => witness.field)
    const literal = requirement.fields.length > 0 && !missingFields.length
    const state = !candidates.length
      ? 'unread'
      : !requirement.literalFieldWitness
        ? 'unknown'
        : literal && !conflictingFields.length && !requirement.semanticConditions.length
          ? 'covered'
          : 'partial'
    return {
      id: requirement.id,
      state,
      requiredFields: requirement.fields,
      missingFields,
      conflictingFields,
      evidenceKeys: candidates.map(coverageEvidenceKey),
      reasonCodes: [
        ...(!candidates.length ? ['NO_FACET_EVIDENCE_SUPPLIED'] : []),
        ...(!requirement.literalFieldWitness ? ['SEMANTIC_FACET_COVERAGE_UNVERIFIED'] : []),
        ...(missingFields.length ? ['REQUESTED_FIELD_VALUE_NOT_SUPPLIED'] : []),
        ...(conflictingFields.length ? ['POTENTIAL_FIELD_VALUE_CONFLICT'] : []),
        ...(requirement.semanticConditions.length ? ['SEMANTIC_CONDITION_UNVERIFIED'] : [])
      ]
    }
  })
  const sourceCompleteness = !sources.length
    ? 'unknown'
    : sources.every((source) => source.knownContentComplete)
      ? 'full'
      : sources.every((source) => source.state === 'unread')
        ? 'unread'
        : sources.some((source) => source.state === 'partial' || source.state === 'unread')
          ? 'partial'
          : 'unknown'
  const sourceBound = hits.every(
    (hit) =>
      !!hit.evidence &&
      sources.some(
        (source) => source.root.type === hit.parentType && source.root.id === hit.parentId && source.versionId === hit.evidence!.versionId
      )
  )
  const reasons = [
    ...(!facets.length ? ['REQUESTED_FACETS_UNVERIFIED'] : []),
    ...(facets.some((facet) => facet.state !== 'covered') ? ['REQUESTED_FACETS_INCOMPLETE'] : []),
    ...(sourceCompleteness !== 'full' || !sourceBound ? ['SOURCE_READING_INCOMPLETE_OR_UNKNOWN'] : []),
    ...(relevance.state === 'unknown' ? ['SEMANTIC_RELEVANCE_UNAVAILABLE'] : relevance.state === 'weak' ? ['ALL_CANDIDATES_WEAK'] : [])
  ]
  return {
    version: 'evidence-coverage-v1',
    relevance,
    facets,
    sources,
    sourceCompleteness,
    sufficiency: !hits.length
      ? 'none'
      : facets.length &&
          facets.every((facet) => facet.state === 'covered') &&
          sourceCompleteness === 'full' &&
          sourceBound &&
          relevance.state === 'strong'
        ? 'enough'
        : 'partial',
    answerSupport: assessAnswerSupport('', hits),
    reasonCodes: reasons,
    suppliedEvidenceKeys: hits.map(coverageEvidenceKey)
  }
}

export type EvidenceStopReason =
  | 'coverage_satisfied'
  | 'no_progress'
  | 'call_budget'
  | 'time_budget'
  | 'result_budget'
  | 'no_facets'
  | 'weak_evidence'
  | 'vector_unavailable'
  | 'semantic_coverage_unverified'
export async function supplementEvidence(options: {
  plan: QueryPlan
  hits: readonly SearchHit[]
  integrity: readonly SourceIntegrity[] | ((hits: readonly SearchHit[]) => readonly SourceIntegrity[])
  guard: () => void
  search: (request: { facetId: string; query: string; deadline: number }) => Promise<readonly SearchHit[]>
  limits?: { maxCalls: number; maxDurationMs: number; maxAddedHits: number }
}) {
  const limits = options.limits ?? { maxCalls: 2, maxDurationMs: 5000, maxAddedHits: 8 }
  if (![limits.maxCalls, limits.maxDurationMs, limits.maxAddedHits].every((value) => Number.isSafeInteger(value) && value >= 0))
    throw new Error('INVALID_SUPPLEMENT_BUDGET')
  const deadline = performance.now() + Math.min(limits.maxDurationMs, 5000),
    hits = [...options.hits]
  const seen = new Set(hits.map(coverageEvidenceKey)),
    attempted = new Set<string>(),
    derived = new Set(options.plan.facets.filter((facet) => facet.derivedFrom).map((facet) => facet.id))
  let calls = 0,
    added = 0,
    stopReason: EvidenceStopReason
  const check = () => {
    options.guard()
  }
  const assessment = () =>
    assessEvidenceCoverage(options.plan, hits, typeof options.integrity === 'function' ? options.integrity(hits) : options.integrity)
  for (;;) {
    check()
    const current = assessment()
    if (current.sufficiency === 'enough') {
      stopReason = 'coverage_satisfied'
      break
    }
    const missing = current.facets.filter((facet) => facet.state !== 'covered' && !attempted.has(facet.id)),
      // The broad parent was already used for initial retrieval. A missing
      // explicit child offers a focused search before repeating that query.
      facet = missing.find((facet) => derived.has(facet.id)) ?? missing[0]
    if (!facet) {
      stopReason = !current.facets.length
        ? 'no_facets'
        : calls > 0 && added === 0
          ? 'no_progress'
          : current.relevance.state === 'weak'
            ? 'weak_evidence'
            : current.relevance.state === 'unknown'
              ? 'vector_unavailable'
              : 'semantic_coverage_unverified'
      break
    }
    if (calls >= Math.min(limits.maxCalls, 2)) {
      stopReason = 'call_budget'
      break
    }
    if (performance.now() >= deadline) {
      stopReason = 'time_budget'
      break
    }
    if (added >= Math.min(limits.maxAddedHits, 8)) {
      stopReason = 'result_budget'
      break
    }
    const requirement = options.plan.facets.find((item) => item.id === facet.id)!
    attempted.add(facet.id)
    calls++
    const result = await options.search({ facetId: facet.id, query: requirement.question, deadline })
    check() // Revocation/cancellation/close is never an ordinary empty result.
    for (const hit of result) {
      const key = coverageEvidenceKey(hit)
      if (seen.has(key)) continue
      if (added >= Math.min(limits.maxAddedHits, 8)) break
      seen.add(key)
      hits.push(hit)
      added++
    }
    // One facet returning only known evidence does not establish that a
    // different missing facet cannot progress. Each is attempted once and all
    // existing call/time/result limits still apply to the whole supplement.
  }
  return { hits, assessment: assessment(), stopReason, calls, added }
}

/** Diagnostics describe the supplied input, not an answer score or an absence
 * proof. Only limitations material to the answer need to be stated to users. */
export function evidenceCoverageFeedback(
  assessment: EvidenceCoverageAssessment,
  stopReason: string,
  zh: boolean,
  readToolsAvailable: boolean
): string {
  const conflicts = assessment.facets.some((facet) => facet.conflictingFields.length)
  const budgetStopped = ['time_budget', 'call_budget', 'result_budget'].includes(stopReason)
  if (zh)
    return [
      '自动覆盖检查只核对明确编号与字段的字面对应；“未核实”表示检查尚未作出语义判断，不表示所供文字没有答案。原件完整性、问题证据覆盖和答案正确性是不同维度。请根据实际提供的文字作答。',
      readToolsAvailable
        ? '若问题所需的值或条件尚未出现在片段中，先在本轮已获准范围内用可用的 source_read、note_read 或 source_outline 补读再回答。这些普通读取无需再次确认；不要只回复“我可以去读”或让用户代替执行已有工具能完成的读取。后续动作仍受本轮工具与上下文预算约束。'
        : '本轮没有可用的普通读取工具；对现有文字仍可回答的要点直接回答，其余说明具体缺口，不暗示再次授权就能获得本轮没有的能力。',
      ...(budgetStopped ? ['自动补检索已达预检预算，这不等于已检查完整原件；若仍可用普通读取工具，应在其自身预算内补齐必要内容。'] : []),
      ...(conflicts ? ['候选字段出现不同值，须核对对象、条件、版本和效力时间并保留差异；不要自行平均或只选最新值。'] : []),
      '回答聚焦用户必需的要点与条件。不要为扩展解释添加未核实事实；额外推论须明确区分。未读到不能推断原件或笔记没有，引用可链接也不证明结论已获支持。仅当权限、工具或信息仍不足时，说明影响答案的限制或请求必要澄清。'
    ].join('\n')
  return [
    'The automatic coverage check only recognizes literal identifier/field witnesses. Unverified means no semantic judgement was made; it does not mean the supplied text lacks an answer. Original-source completeness, question coverage and answer correctness are separate dimensions. Answer from the supplied text.',
    readToolsAvailable
      ? 'If a requested value or condition is missing from the excerpts, first use available source_read, note_read or source_outline within the already authorized scope. Ordinary reads require no additional confirmation. Do not merely offer to read or ask the user to do what an available read tool can do. All actions remain subject to their tool and context budgets.'
      : 'No ordinary read tool is available this turn. Answer what the supplied text supports and state the remaining gaps; do not suggest another approval would enable an unavailable capability.',
    ...(budgetStopped
      ? [
          'Automatic supplemental search reached its precheck budget; this does not establish full original-source coverage. Available ordinary reads retain their own budgets.'
        ]
      : []),
    ...(conflicts
      ? [
          'Different field values need object, condition, version and effective-date checks. Preserve differences; do not average or simply choose the newest value.'
        ]
      : []),
    'Focus on the requested facts and conditions. Do not add unverified facts to expand an explanation; label additional inference. Unread does not mean absent from originals or notes, and linked citations do not prove claims. Explain material limitations or ask for necessary clarification only when permission, tools or information remain insufficient.'
  ].join('\n')
}
