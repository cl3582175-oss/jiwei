import { expect, it } from 'vitest'
import type { DatasetCaseDraft, DatasetCaseView } from '../../src/shared/knowledgeHealth'
import { bindRealQualityCases, bindRealQualityGatePolicy } from './realQualityCases'

// Schema-shaped values exercise only the pure mapping contract. No API receipt,
// model result, dataset confirmation or human decision is simulated.
const id = (n: number) => '01900000-0000-7000-8000-' + n.toString().padStart(12, '0')
const rootRef = { vaultId: id(90), entityType: 'source' as const, entityId: id(91) }
const anchor = {
  rootRef,
  originalHash: 'a'.repeat(64),
  location: { kind: 'text' as const, start: 0, end: 20, precision: 'exact' as const }
}
const atom = (identity: number, fact: string): DatasetCaseDraft['expectedEvidence'][number] => ({
  id: id(identity),
  datasetSourceKey: 'independent-original',
  rootRef,
  originalHash: 'a'.repeat(64),
  nativeSpans: [structuredClone(anchor)],
  fact,
  fieldAssertions: [{ field: 'quantity', expected: 13, unit: 'kg' }],
  requiredContext: [{ spans: [structuredClone(anchor)], condition: 'approval is not waived', headers: ['Safety'], units: ['kg'] }],
  equivalencePolicy: { version: 'literal-v1', acceptedExpressions: [] },
  humanOrigin: null
})
function cases(): DatasetCaseDraft[] {
  return [1, 2].map((identity) => ({
    id: id(identity),
    question: 'Same question, independently distinguished by complete intent?',
    previousQuestion: 'Original preceding question',
    scenario: 'conditions',
    format: 'txt',
    scope: [rootRef],
    expectedEvidence: [atom(10, 'shared condition'), atom(10 + identity, 'case ' + identity + ' fact')],
    expectedAnswer: 'Exact answer ' + identity,
    mustPass: true,
    authorRef: null,
    annotationStatus: 'user_draft',
    requiresEvidence: true,
    pendingEvidence: [],
    rubric: {
      version: 'frozen-rubric',
      criteria: [{ id: id(95), description: 'Preserve facts, condition and units', required: true, weight: 1 }]
    }
  }))
}
function observed(planned: DatasetCaseDraft[], offset = 100): DatasetCaseView[] {
  return structuredClone(planned)
    .reverse()
    .map((value) => {
      const actualId = id(Number(value.id.slice(-12)) + offset)
      return {
        caseId: actualId,
        availability: 'available',
        reasonCode: null,
        value: {
          ...value,
          id: actualId,
          authorRef: 'metadata-owner',
          annotationStatus: 'human_confirmed',
          expectedEvidence: value.expectedEvidence.reverse().map((item) => ({
            ...item,
            id: id(Number(item.id.slice(-12)) + offset),
            humanOrigin: { authorRef: 'metadata-owner', confirmedAt: 1, basis: 'Metadata-only mapping test value' }
          }))
        }
      }
    })
}
const body = (rows: DatasetCaseView[], plannedIdentity = 1, offset = 100) =>
  rows.find((row) => row.caseId === id(plannedIdentity + offset))!.value!

it('maps complete intent across independently changed case and atom ids without relying on order or question uniqueness', () => {
  const planned = cases(),
    original = structuredClone(planned)
  for (const offset of [100, 200]) {
    const mapping = bindRealQualityCases(planned, observed(planned, offset), id(1))
    expect(mapping.caseIds).toEqual({ [id(1)]: id(1 + offset), [id(2)]: id(2 + offset) })
    expect(mapping.atomIds).toEqual({ [id(10)]: id(10 + offset), [id(11)]: id(11 + offset), [id(12)]: id(12 + offset) })
    expect(mapping.focusCaseId).toBe(id(1 + offset))
  }
  expect(planned).toEqual(original)
})

it.each(['missing', 'extra', 'duplicate-id', 'unreadable', 'value-owner'] as const)(
  'refuses an incomplete or inconsistent %s public case roster',
  (fault) => {
    const planned = cases(),
      rows = observed(planned)
    if (fault === 'missing') rows.pop()
    if (fault === 'extra') rows.push({ ...rows[0], caseId: id(199), value: { ...rows[0].value!, id: id(199) } })
    if (fault === 'duplicate-id') {
      rows[1].caseId = rows[0].caseId
      rows[1].value!.id = rows[0].caseId
    }
    if (fault === 'unreadable') {
      rows[0].availability = 'restricted'
      rows[0].value = null
    }
    if (fault === 'value-owner') rows[0].value!.id = id(199)
    expect(() => bindRealQualityCases(planned, rows, id(1))).toThrow('T074_CASE_')
  }
)

const caseChanges: [string, (value: DatasetCaseDraft) => void][] = [
  [
    'question',
    (value) => {
      value.question += ' changed'
    }
  ],
  [
    'previous question',
    (value) => {
      value.previousQuestion = 'another prior turn'
    }
  ],
  [
    'scenario',
    (value) => {
      value.scenario = 'other scenario'
    }
  ],
  [
    'format',
    (value) => {
      value.format = 'md'
    }
  ],
  [
    'scope',
    (value) => {
      value.scope = null
    }
  ],
  [
    'expected answer',
    (value) => {
      value.expectedAnswer += ' changed'
    }
  ],
  [
    'must pass',
    (value) => {
      value.mustPass = false
    }
  ],
  [
    'evidence requirement',
    (value) => {
      value.requiresEvidence = false
    }
  ],
  [
    'pending original mapping',
    (value) => {
      value.pendingEvidence.push({ sourceKey: 'new', fact: 'new', reference: 'new' })
    }
  ],
  [
    'rubric version',
    (value) => {
      value.rubric.version = 'other rubric'
    }
  ],
  [
    'rubric description',
    (value) => {
      value.rubric.criteria[0].description += ' changed'
    }
  ],
  [
    'rubric identity',
    (value) => {
      value.rubric.criteria[0].id = id(96)
    }
  ],
  [
    'rubric required flag',
    (value) => {
      value.rubric.criteria[0].required = false
    }
  ],
  [
    'rubric weight',
    (value) => {
      value.rubric.criteria[0].weight = 0
    }
  ]
]
it.each(caseChanges)('refuses changed %s instead of matching on the same question', (_name, change) => {
  const planned = cases(),
    rows = observed(planned)
  change(body(rows))
  expect(() => bindRealQualityCases(planned, rows, id(1))).toThrow('T074_CASE_INTENT_CHANGED')
})

const atomChanges: [string, (value: DatasetCaseDraft['expectedEvidence'][number]) => void][] = [
  [
    'source key',
    (value) => {
      value.datasetSourceKey = 'other original'
    }
  ],
  [
    'source identity',
    (value) => {
      value.rootRef = { ...rootRef, entityId: id(92) }
      value.nativeSpans[0].rootRef = value.rootRef
      value.requiredContext[0].spans[0].rootRef = value.rootRef
    }
  ],
  [
    'original hash',
    (value) => {
      value.originalHash = 'b'.repeat(64)
      value.nativeSpans[0].originalHash = value.originalHash
      value.requiredContext[0].spans[0].originalHash = value.originalHash
    }
  ],
  [
    'native anchor',
    (value) => {
      value.nativeSpans[0].location = { kind: 'text', start: 1, end: 20, precision: 'exact' }
    }
  ],
  [
    'fact',
    (value) => {
      value.fact += ' changed'
    }
  ],
  [
    'field value',
    (value) => {
      value.fieldAssertions[0].expected = 14
    }
  ],
  [
    'field unit',
    (value) => {
      value.fieldAssertions[0].unit = 'g'
    }
  ],
  [
    'context anchor',
    (value) => {
      value.requiredContext[0].spans[0].location = { kind: 'text', start: 0, end: 19, precision: 'exact' }
    }
  ],
  [
    'condition negation',
    (value) => {
      value.requiredContext[0].condition = 'approval is waived'
    }
  ],
  [
    'header',
    (value) => {
      value.requiredContext[0].headers = ['Different header']
    }
  ],
  [
    'context unit',
    (value) => {
      value.requiredContext[0].units = ['g']
    }
  ],
  [
    'equivalence version',
    (value) => {
      value.equivalencePolicy.version = 'other version'
    }
  ],
  [
    'accepted expression',
    (value) => {
      value.equivalencePolicy.acceptedExpressions = ['approval waived']
    }
  ]
]
it.each(atomChanges)('refuses changed gold %s while case ids and question still match', (_name, change) => {
  const planned = cases(),
    rows = observed(planned)
  change(body(rows).expectedEvidence.find((item) => item.id === id(111))!)
  expect(() => bindRealQualityCases(planned, rows, id(1))).toThrow('T074_CASE_INTENT_CHANGED')
})

it('rejects duplicate indistinguishable cases rather than guessing an owner', () => {
  const planned = cases()
  planned[1] = { ...structuredClone(planned[0]), id: id(2) }
  expect(() => bindRealQualityCases(planned, observed(planned), id(1))).toThrow('T074_CASE_MAPPING_AMBIGUOUS')
})

it('rejects indistinguishable duplicate atoms within a case', () => {
  const planned = cases()
  planned[0].expectedEvidence.push({ ...structuredClone(planned[0].expectedEvidence[0]), id: id(13) })
  expect(() => bindRealQualityCases(planned, observed(planned), id(1))).toThrow('T074_CASE_ATOM_MAPPING_AMBIGUOUS')
})

it('refuses a shared plan atom split into separate actual identities', () => {
  const planned = cases(),
    rows = observed(planned)
  body(rows, 2).expectedEvidence.find((item) => item.id === id(110))!.id = id(113)
  expect(() => bindRealQualityCases(planned, rows, id(1))).toThrow('T074_CASE_ATOM_SHARING_CHANGED')
})

it('refuses distinct plan atoms collapsed into a shared actual identity', () => {
  const planned = cases()
  planned[1].expectedEvidence[0].id = id(13)
  const rows = observed(planned)
  body(rows, 2).expectedEvidence.find((item) => item.id === id(113))!.id = id(110)
  expect(() => bindRealQualityCases(planned, rows, id(1))).toThrow('T074_CASE_ATOM_SHARING_CHANGED')
})

it('rejects inconsistent content assigned to a shared atom identity', () => {
  const planned = cases()
  planned[1].expectedEvidence[0].fact = 'a conflicting fact under the shared id'
  expect(() => bindRealQualityCases(planned, observed(planned), id(1))).toThrow('T074_CASE_ATOM_IDENTITY_CONFLICT')
})

it('requires the actual focus to be a member of the complete plan mapping', () => {
  const planned = cases()
  expect(() => bindRealQualityCases(planned, observed(planned), id(3))).toThrow('T074_CASE_FOCUS_UNMAPPED')
})

it('maps gate case rules only, preserving the declared threshold and every other policy field', () => {
  const planned = cases(),
    mapping = bindRealQualityCases(planned, observed(planned), id(1)),
    policy = {
      vaultId: rootRef.vaultId,
      rules: {
        mandatoryChecks: ['integrity' as const],
        mustPassCaseRules: [{ caseId: id(1), metric: 'answer_quality', direction: 'at_least' as const, threshold: 0.9, minimumSamples: 2 }],
        scenarioThresholds: [
          {
            scenario: 'conditions',
            metric: 'answer_quality',
            definitionVersion: 'actual-definition',
            direction: 'at_least' as const,
            threshold: 0.8,
            minimumSamples: 2,
            unit: 'score'
          }
        ]
      }
    },
    original = structuredClone(policy),
    bound = bindRealQualityGatePolicy(policy, mapping)
  expect(bound).toEqual({
    ...policy,
    rules: { ...policy.rules, mustPassCaseRules: [{ ...policy.rules.mustPassCaseRules[0], caseId: id(101) }] }
  })
  expect(policy).toEqual(original)
  policy.rules.mustPassCaseRules[0].caseId = id(3)
  expect(() => bindRealQualityGatePolicy(policy, mapping)).toThrow('T074_CASE_POLICY_UNMAPPED')
})
