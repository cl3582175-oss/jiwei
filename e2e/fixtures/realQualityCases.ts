import type { DatasetCaseDraft, DatasetCaseView } from '../../src/shared/knowledgeHealth'
import { DatasetCaseDraftSchema, healthInputs, type HealthInput } from '../../src/shared/knowledgeHealthSchemas'
import { DomainIdSchema } from '../../src/shared/ragCore'

export type RealQualityCaseBindings = Readonly<{
  caseIds: Readonly<Record<string, string>>
  atomIds: Readonly<Record<string, string>>
  focusCaseId: string
}>
function fail(code: string): never {
  throw new Error('T074_CASE_' + code)
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    )
  const serialized = JSON.stringify(value)
  if (serialized === undefined) fail('INPUT_INVALID')
  return serialized
}
type IndexedCase = { id: string; atoms: Map<string, string> }
function index(cases: readonly DatasetCaseDraft[]) {
  const ids = new Set<string>(),
    atoms = new Map<string, string>(),
    contents = new Map<string, IndexedCase>()
  for (const raw of cases) {
    const parsed = DatasetCaseDraftSchema.safeParse(raw)
    if (!parsed.success) fail('INPUT_INVALID')
    const { id, authorRef: _author, annotationStatus: _annotation, expectedEvidence, ...body } = parsed.data
    if (ids.has(id)) fail('DUPLICATE_ID')
    ids.add(id)
    const ownAtoms = new Map<string, string>()
    for (const { id: atomId, humanOrigin: _humanOrigin, ...intent } of expectedEvidence) {
      const content = canonical(intent)
      if (atoms.has(atomId) && atoms.get(atomId) !== content) fail('ATOM_IDENTITY_CONFLICT')
      if (ownAtoms.has(content)) fail('ATOM_MAPPING_AMBIGUOUS')
      atoms.set(atomId, content)
      ownAtoms.set(content, atomId)
    }
    // Cases and expectedEvidence are owner-addressed sets. All nested rubric,
    // original coordinates, conditions, units and assertion arrays stay exact.
    const content = canonical({ ...body, expectedEvidence: [...ownAtoms.keys()].sort() })
    if (contents.has(content)) fail('MAPPING_AMBIGUOUS')
    contents.set(content, { id, atoms: ownAtoms })
  }
  return { contents, atoms }
}
const stable = (values: ReadonlyMap<string, string>) =>
  Object.freeze(Object.fromEntries([...values].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))

/** Main rebuilds case and atom identities on save and confirmation. Bind by the
 * entire intent, and preserve the global atom-sharing graph as a bijection.
 * No current/candidate text or title can replace a missing original assertion. */
export function bindRealQualityCases(
  planned: readonly DatasetCaseDraft[],
  observed: readonly DatasetCaseView[],
  focusCaseId: string
): RealQualityCaseBindings {
  if (!planned.length || planned.length > 10000 || observed.length !== planned.length) fail('ROSTER_INCOMPLETE')
  const actual = observed.map((item) => {
      if (item.availability !== 'available' || item.reasonCode !== null || !item.value || item.caseId !== item.value.id)
        fail('OWNER_UNAVAILABLE')
      return item.value
    }),
    requested = index(planned),
    current = index(actual),
    caseIds = new Map<string, string>(),
    atomIds = new Map<string, string>(),
    actualAtoms = new Map<string, string>()
  for (const [content, requestedCase] of requested.contents) {
    const actualCase = current.contents.get(content)
    if (!actualCase) fail('INTENT_CHANGED')
    caseIds.set(requestedCase.id, actualCase.id)
    for (const [atomContent, requestedId] of requestedCase.atoms) {
      const actualId = actualCase.atoms.get(atomContent)
      if (!actualId) fail('INTENT_CHANGED')
      if (
        (atomIds.has(requestedId) && atomIds.get(requestedId) !== actualId) ||
        (actualAtoms.has(actualId) && actualAtoms.get(actualId) !== requestedId)
      )
        fail('ATOM_SHARING_CHANGED')
      atomIds.set(requestedId, actualId)
      actualAtoms.set(actualId, requestedId)
    }
  }
  if (caseIds.size !== observed.length || atomIds.size !== requested.atoms.size || actualAtoms.size !== current.atoms.size)
    fail('ROSTER_INCOMPLETE')
  const focus = caseIds.get(focusCaseId)
  if (!focus) fail('FOCUS_UNMAPPED')
  return Object.freeze({ caseIds: stable(caseIds), atomIds: stable(atomIds), focusCaseId: focus })
}

/** Only case identities change. Policy thresholds, metric versions, sample
 * requirements and every other user-specified rule retain their exact values. */
export function bindRealQualityGatePolicy(
  policy: HealthInput<'saveGatePolicy'>,
  bindings: RealQualityCaseBindings
): HealthInput<'saveGatePolicy'> {
  const input = healthInputs.saveGatePolicy.parse(policy)
  input.rules.mustPassCaseRules = input.rules.mustPassCaseRules.map((rule) => {
    if (!Object.hasOwn(bindings.caseIds, rule.caseId)) fail('POLICY_UNMAPPED')
    const actualId = DomainIdSchema.safeParse(bindings.caseIds[rule.caseId])
    if (!actualId.success) fail('POLICY_UNMAPPED')
    return { ...rule, caseId: actualId.data }
  })
  return input
}
