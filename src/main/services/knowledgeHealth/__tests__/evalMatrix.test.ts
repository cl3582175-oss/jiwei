import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { payloadHash } from '../../../db/derivedPayloads'

const planId = '019abcde-0000-7000-8000-000000000001',
  firstCase = '019abcde-0000-7000-8000-000000000002',
  secondCase = '019abcde-0000-7000-8000-000000000003',
  baseline = '019abcde-0000-7000-8000-000000000004',
  candidate = '019abcde-0000-7000-8000-000000000005'

async function api() {
  const value = await import('../evalMatrix').catch(() => null)
  expect(value?.buildExpectedMatrix, 'evaluation must expand the complete frozen denominator before collecting outcomes').toBeTypeOf(
    'function'
  )
  return value!
}

it('expands exactly four stable cells for two configurations and two repetitions and hashes SQLite canonical bytes', async () => {
  const { buildExpectedMatrix } = await api()
  const matrix = buildExpectedMatrix({ planId, caseIds: [firstCase], configurationIds: [candidate, baseline], repetitions: 2 })
  const expected = [
    { planId, caseId: firstCase, configurationId: baseline, repetition: 1 },
    { planId, caseId: firstCase, configurationId: baseline, repetition: 2 },
    { planId, caseId: firstCase, configurationId: candidate, repetition: 1 },
    { planId, caseId: firstCase, configurationId: candidate, repetition: 2 }
  ]
  expect(matrix.cells).toEqual(expected)
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE matrix(plan_id text,case_id text,configuration_id text,repetition integer)')
    for (const cell of expected)
      db.prepare('INSERT INTO matrix VALUES(?,?,?,?)').run(cell.planId, cell.caseId, cell.configurationId, cell.repetition)
    const canonical = db
      .prepare(
        `SELECT json_group_array(json_object('planId',plan_id,'caseId',case_id,'configurationId',configuration_id,'repetition',repetition)) bytes
      FROM (SELECT * FROM matrix ORDER BY case_id,configuration_id,repetition)`
      )
      .get() as { bytes: string }
    expect(matrix.matrixHash).toBe(payloadHash(canonical.bytes))
  } finally {
    db.close()
  }
  expect(buildExpectedMatrix({ planId, caseIds: [firstCase], configurationIds: [baseline, candidate], repetitions: 2 })).toEqual(matrix)
})

it('refuses empty, duplicate or non-integral dimensions instead of producing a smaller denominator', async () => {
  const { buildExpectedMatrix } = await api()
  const input = { planId, caseIds: [firstCase, secondCase], configurationIds: [baseline], repetitions: 1 }
  for (const override of [
    { caseIds: [] },
    { caseIds: [firstCase, firstCase] },
    { configurationIds: [] },
    { configurationIds: [baseline, baseline] },
    { repetitions: 0 },
    { repetitions: 1.5 }
  ])
    expect(() => buildExpectedMatrix({ ...input, ...override })).toThrow()
  expect(buildExpectedMatrix(input).cells).toHaveLength(2)
})
