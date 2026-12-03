import { afterEach, beforeEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'

let db: Database.Database
const hash = 'a'.repeat(64)
function open() {
  db = new Database(':memory:')
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
}
beforeEach(() => {
  open()
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
})
afterEach(() => db.close())
function row(table: string, values: Record<string, string | number | null>) {
  const value = { id: uuidv7(), created_at: 1, ...values }
  db.prepare(
    `INSERT INTO ${table}(${Object.keys(value).join(',')}) VALUES(${Object.keys(value)
      .map(() => '?')
      .join(',')})`
  ).run(...Object.values(value))
  return value.id
}
function seed(legacy = false) {
  const datasetId = row('eval_datasets', { name: 'Storage engineering fixture', updated_at: 1 }),
    versionId = row('eval_dataset_versions', {
      dataset_id: datasetId,
      version: 1,
      collection_hash: hash,
      state: 'draft',
      annotation_provenance: '"human_confirmed"'
    }),
    caseId = row('eval_cases', {
      version_id: versionId,
      scenario: 'boundary',
      format: 'text',
      scope: '[]',
      expected_atom_refs: '[]',
      must_pass: 1,
      author: 'fixture',
      status: 'confirmed',
      availability: 'unavailable'
    }),
    manifestId = row('index_manifests', {
      member_hash: hash,
      lexical_binding: '{"state":"unavailable"}',
      vector_binding: '{"state":"vector_unavailable","reasonCode":"FIXTURE"}',
      strategy_hash: hash,
      purpose: 'ingest',
      state: 'building'
    }),
    gate = row('quality_gate_policies', {
      policy_version: 'fixture',
      mandatory_checks: '[]',
      must_pass_case_rules: '{}',
      scenario_thresholds: '{}',
      sample_rules: '{}'
    }),
    configurationId = uuidv7(),
    planId = row('eval_plans', {
      dataset_version_id: (db.prepare("UPDATE eval_dataset_versions SET frozen_at=2,state='frozen' WHERE id=?").run(versionId), versionId),
      configurations: JSON.stringify([
        {
          id: configurationId,
          manifestId,
          role: 'baseline',
          modelProfileId: legacy ? configurationId : null,
          strategyHash: hash,
          parserProfileId: configurationId,
          controlHash: hash,
          changedVariables: []
        }
      ]),
      baseline_manifest_id: manifestId,
      candidate_manifest_id: manifestId,
      model_hash: legacy ? hash : null,
      strategy_hash: hash,
      control_hash: hash,
      repetitions: 1,
      budget: '{}',
      matrix_hash: hash,
      result_selection_policy: '{"selection":"first_valid_completion"}',
      model_profile_id: legacy ? configurationId : null,
      metric_version: 'fixture-v1',
      gate_policy_id: gate,
      judge_prompt_hash: hash,
      judge_parser_hash: hash,
      plan_hash: hash,
      ...(!legacy ? { evaluation_mode: 'retrieval', result_kind: 'engineering_fixture', dataset_hash: hash, rubric_hash: hash } : {})
    }),
    cellId = row('eval_expected_matrix', {
      plan_id: planId,
      dataset_version_id: versionId,
      case_id: caseId,
      configuration_id: configurationId,
      repetition: 1,
      source_bindings: '[]'
    })
  const cells = [{ planId, caseId, configurationId, repetition: 1 }]
  db.prepare('UPDATE eval_plans SET matrix_hash=?,frozen_at=3 WHERE id=?').run(payloadHash(JSON.stringify(cells)), planId)
  return { planId, cellId, versionId, caseId }
}
function outcome(
  owner: ReturnType<typeof seed>,
  score: number | string,
  legacy = false,
  expiresAt = 100,
  resultOverrides: Record<string, string | number | null> = {}
) {
  const provenance: Record<string, string | number | null> = legacy
      ? {}
      : { result_kind: 'engineering_fixture', control_hash: hash, rubric_hash: hash },
    runId = row('eval_runs', {
      eval_plan_id: owner.planId,
      parser_version: 'fixture',
      metric_version: 'fixture-v1',
      status: 'running',
      budget: '{}',
      updated_at: 1,
      ...provenance
    }),
    executionId = row('eval_execution_attempts', {
      run_id: runId,
      matrix_cell_id: owner.cellId,
      attempt: 1,
      status: 'complete',
      trace_refs: '[]'
    }),
    scoringId = row('eval_scoring_attempts', {
      execution_attempt_id: executionId,
      attempt: 1,
      judge_type: 'deterministic',
      judge_profile: '{}',
      metric_version: 'fixture-v1',
      status: 'complete',
      ...(!legacy ? { rubric_hash: hash, expires_at: expiresAt } : {})
    }),
    resultId = row('eval_case_results', {
      matrix_cell_id: owner.cellId,
      run_id: runId,
      execution_attempt_id: executionId,
      scoring_attempt_id: scoringId,
      dimension: 'retrieval',
      status: 'complete',
      raw_score: score,
      effective_score: score,
      case_verdict: score ? 'pass' : 'fail',
      trace_refs: '[]',
      judge_type: 'deterministic',
      ...provenance,
      ...resultOverrides
    })
  return { runId, executionId, scoringId, resultId }
}

it('0065 preserves unknown legacy ownership and rejects manufacturing a live claim, reservations or authorization observations', () => {
  const owner = seed(),
    measured = outcome(owner, 1)
  expect(db.prepare('SELECT execution_policy FROM eval_plans WHERE id=?').get(owner.planId)).toEqual({ execution_policy: null })
  expect(
    db
      .prepare('SELECT job_id,generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd FROM eval_runs WHERE id=?')
      .get(measured.runId)
  ).toEqual({ job_id: null, generation_reserved_calls: null, generation_reserved_tokens: null, generation_reserved_usd: null })
  expect(() =>
    db
      .prepare('UPDATE eval_runs SET active_cell_id=?,active_execution_id=?,active_attempt=2,active_started_at=5 WHERE id=?')
      .run(owner.cellId, uuidv7(), measured.runId)
  ).toThrow('EVAL_EXECUTION_OWNER_INVALID')
  expect(() =>
    db
      .prepare('UPDATE eval_runs SET generation_reserved_calls=0,generation_reserved_tokens=0,generation_reserved_usd=0 WHERE id=?')
      .run(measured.runId)
  ).toThrow('EVAL_EXECUTION_OWNER_INVALID')
  expect(() => db.prepare("UPDATE eval_plans SET execution_policy='{}' WHERE id=?").run(owner.planId)).toThrow(
    'EVAL_EXECUTION_POLICY_IMMUTABLE'
  )
  expect(() =>
    db.prepare("UPDATE eval_execution_attempts SET authorization_observation='{}' WHERE id=?").run(measured.executionId)
  ).toThrow('EVAL_EXECUTION_FACT_IMMUTABLE')
  expect(db.prepare('SELECT answer_hash FROM eval_execution_attempts WHERE id=?').get(measured.executionId)).toEqual({ answer_hash: null })
  expect(() => db.prepare('UPDATE eval_execution_attempts SET answer_hash=? WHERE id=?').run(hash, measured.executionId)).toThrow(
    'EVAL_EXECUTION_FACT_IMMUTABLE'
  )
  expect(
    db.prepare('SELECT judge_reserved_calls,judge_reserved_tokens,judge_reserved_usd FROM eval_runs WHERE id=?').get(measured.runId)
  ).toEqual({ judge_reserved_calls: null, judge_reserved_tokens: null, judge_reserved_usd: null })
  expect(() =>
    db.prepare('UPDATE eval_runs SET judge_reserved_calls=0,judge_reserved_tokens=0,judge_reserved_usd=0 WHERE id=?').run(measured.runId)
  ).toThrow('EVAL_SCORING_OWNER_INVALID')
  expect(() =>
    db
      .prepare(
        'UPDATE eval_runs SET active_scoring_id=?,active_scoring_execution_id=?,active_scoring_attempt=1,active_scoring_started_at=5 WHERE id=?'
      )
      .run(uuidv7(), measured.executionId, measured.runId)
  ).toThrow('EVAL_SCORING_OWNER_INVALID')
  expect(() => db.prepare("UPDATE eval_plans SET judge_binding='{}' WHERE id=?").run(owner.planId)).toThrow('EVAL_JUDGE_BINDING_IMMUTABLE')
  expect(() =>
    row('eval_execution_attempts', {
      run_id: measured.runId,
      matrix_cell_id: owner.cellId,
      attempt: 2,
      status: 'complete',
      trace_refs: '[]',
      generation_reserved_calls: 0,
      generation_reserved_tokens: 0,
      generation_reserved_usd: 0
    })
  ).toThrow('EVAL_EXECUTION_OWNER_INVALID')
})

it('selects the first valid low score across same-plan runs and never substitutes a later high score after expiry or source restoration', async () => {
  const api = await import('../evalMatrix')
  expect(api.readExpectedOutcomes, 'selection must be owned before metrics consume any attempts').toBeTypeOf('function')
  const owner = seed(),
    first = outcome(owner, 0),
    second = outcome(owner, 1, false, 1000),
    cases = new Map([[owner.caseId, { availability: 'available' as const, reasonCode: null }]])
  const read = (now: number) => api.readExpectedOutcomes(db, owner.planId, { dimension: 'retrieval', currentCases: cases, now })
  expect(read(5).outcomes).toMatchObject([{ resultId: first.resultId, status: 'complete', effectiveScore: 0, caseVerdict: 'fail' }])
  expect(read(200).outcomes).toMatchObject([
    {
      resultId: first.resultId,
      status: 'invalidated',
      rawScore: null,
      effectiveScore: null,
      reasonCode: 'SCORING_EXPIRED',
      attributionVersion: 1
    }
  ])
  expect(read(5).outcomes).toMatchObject([{ resultId: first.resultId, status: 'invalidated', effectiveScore: null }])
  expect(db.prepare('SELECT effective_score FROM eval_case_results WHERE id=?').get(first.resultId)).toEqual({ effective_score: 0 })
  expect(db.prepare('SELECT effective_score FROM eval_case_results WHERE id=?').get(second.resultId)).toEqual({ effective_score: 1 })
  expect(db.prepare('SELECT count(*) n FROM eval_expected_matrix WHERE plan_id=?').get(owner.planId)).toEqual({ n: 1 })
  const other = seed(),
    measured = outcome(other, 1),
    states = new Map([[other.caseId, { availability: 'restricted' as const, reasonCode: 'SOURCE_REVOKED' }]])
  expect(api.readExpectedOutcomes(db, other.planId, { dimension: 'retrieval', currentCases: states, now: 5 }).outcomes).toMatchObject([
    { resultId: measured.resultId, status: 'invalidated', effectiveScore: null }
  ])
  expect(
    api.readExpectedOutcomes(db, other.planId, {
      dimension: 'retrieval',
      currentCases: new Map([[other.caseId, { availability: 'available', reasonCode: null }]]),
      now: 5
    }).outcomes
  ).toMatchObject([{ resultId: measured.resultId, status: 'invalidated', reasonCode: 'SOURCE_REVOKED' }])
})

it('left joins an unstarted blocked cell and real failed/unscored attempts without inventing result identities', async () => {
  const api = await import('../evalMatrix')
  expect(api.readExpectedOutcomes).toBeTypeOf('function')
  const owner = seed(),
    states = new Map([[owner.caseId, { availability: 'unavailable' as const, reasonCode: 'OCR_NOT_INSTALLED' }]])
  expect(api.readExpectedOutcomes(db, owner.planId, { dimension: 'retrieval', currentCases: states, now: 5 }).outcomes).toMatchObject([
    { resultId: null, status: 'blocked', executionState: 'not_started', executionAttemptId: null }
  ])
  const runId = row('eval_runs', {
      eval_plan_id: owner.planId,
      parser_version: 'fixture',
      metric_version: 'fixture-v1',
      status: 'running',
      budget: '{}',
      updated_at: 1,
      result_kind: 'engineering_fixture',
      control_hash: hash,
      rubric_hash: hash
    }),
    executionId = row('eval_execution_attempts', {
      run_id: runId,
      matrix_cell_id: owner.cellId,
      attempt: 1,
      status: 'failed',
      trace_refs: '[]'
    }),
    available = new Map([[owner.caseId, { availability: 'available' as const, reasonCode: null }]])
  expect(api.readExpectedOutcomes(db, owner.planId, { dimension: 'retrieval', currentCases: available, now: 5 }).outcomes).toMatchObject([
    { resultId: null, status: 'failed', executionState: 'failed', executionAttemptId: executionId, scoringAttemptId: null }
  ])
  const retry = row('eval_execution_attempts', {
    run_id: runId,
    matrix_cell_id: owner.cellId,
    attempt: 2,
    status: 'complete',
    trace_refs: '[]'
  })
  expect(api.readExpectedOutcomes(db, owner.planId, { dimension: 'retrieval', currentCases: available, now: 5 }).outcomes).toMatchObject([
    { resultId: null, status: 'unscored', executionState: 'completed', executionAttemptId: retry }
  ])
  expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
})

it('reads the full frozen matrix independently of attempts and refuses a missing persisted cell', async () => {
  const api = await import('../evalMatrix')
  expect(api.readExpectedMatrix, 'reopened readers must verify persisted matrix membership and hash').toBeTypeOf('function')
  const owner = seed(),
    before = api.readExpectedMatrix(db, owner.planId)
  outcome(owner, 0)
  expect(api.readExpectedMatrix(db, owner.planId).matrix).toEqual(before.matrix)
  expect(before.matrix.cells).toHaveLength(1)
  const damaged = seed()
  db.exec('DROP TRIGGER eval_expected_matrix_retain_identity')
  // Simulate a damaged file in the isolated engineering database; production
  // cannot remove a frozen matrix row through its retained-identity guard.
  db.prepare('DELETE FROM eval_expected_matrix WHERE id=?').run(damaged.cellId)
  expect(() => api.readExpectedMatrix(db, damaged.planId)).toThrow('EVALUATION_MATRIX_INVALID')
})

it('stores a model-free retrieval fixture honestly and assigns completion order at the result owner', () => {
  const owner = seed(),
    first = outcome(owner, 0),
    second = outcome(owner, 1)
  expect(db.prepare('SELECT model_profile_id,model_hash,model_binding FROM eval_plans WHERE id=?').get(owner.planId)).toEqual({
    model_profile_id: null,
    model_hash: null,
    model_binding: null
  })
  const stored = db.prepare('SELECT id,completion_sequence FROM eval_case_results ORDER BY completion_sequence').all() as {
    id: string
    completion_sequence: number
  }[]
  expect(stored.map((value) => value.id)).toEqual([first.resultId, second.resultId])
  expect(stored[1].completion_sequence).toBeGreaterThan(stored[0].completion_sequence)
  expect(() => db.prepare('UPDATE eval_case_results SET completion_sequence=100 WHERE id=?').run(first.resultId)).toThrow()
  expect(() =>
    db.prepare('INSERT OR REPLACE INTO eval_case_results SELECT * FROM eval_case_results WHERE id=?').run(first.resultId)
  ).toThrow()
})

it('rejects mismatched new run/result provenance and appends a terminal attribution without changing a measured score', () => {
  const owner = seed(),
    result = outcome(owner, 0)
  expect(() =>
    row('eval_runs', {
      eval_plan_id: owner.planId,
      parser_version: 'fixture',
      metric_version: 'fixture-v1',
      status: 'running',
      budget: '{}',
      updated_at: 1,
      result_kind: 'normal_chain_answer',
      control_hash: hash,
      rubric_hash: hash
    })
  ).toThrow()
  const base = db.prepare('SELECT * FROM eval_case_results WHERE id=?').get(result.resultId) as Record<string, string | number | null>
  const { completion_sequence: _sequence, id: _id, ...rest } = base
  const attributionId = row('eval_case_results', {
    ...rest,
    attribution_of: result.resultId,
    attribution_version: 1,
    status: 'invalidated',
    raw_score: null,
    effective_score: null,
    case_verdict: 'invalidated',
    reason_code: 'SOURCE_REVOKED'
  })
  expect(db.prepare('SELECT * FROM eval_case_results WHERE id=?').get(result.resultId)).toEqual(base)
  expect(db.prepare('SELECT attribution_of,attribution_version FROM eval_case_results WHERE id=?').get(attributionId)).toEqual({
    attribution_of: result.resultId,
    attribution_version: 1
  })
  expect(() => row('eval_case_results', { ...rest, attribution_of: result.resultId, attribution_version: 2 })).toThrow()
  expect(() => row('eval_case_results', { ...rest, result_kind: 'normal_chain_answer', scoring_attempt_id: result.scoringId })).toThrow()
})

it('rejects a nonnumeric completed score at the actual result storage boundary', () => {
  const owner = seed()
  expect(() => outcome(owner, 'not-a-number')).toThrow('EVAL_RESULT_PROVENANCE_INVALID')
})

it('keeps an actual invalidated or unscored result diagnostic when no valid completion exists yet', async () => {
  const api = await import('../evalMatrix'),
    owner = seed(),
    invalidated = outcome(owner, 0, false, 100, {
      status: 'invalidated',
      raw_score: null,
      effective_score: null,
      case_verdict: 'invalidated',
      reason_code: 'CONTROL_CHANGED'
    }),
    currentCases = new Map([[owner.caseId, { availability: 'available' as const, reasonCode: null }]])
  expect(api.readExpectedOutcomes(db, owner.planId, { dimension: 'retrieval', currentCases, now: 5 }).outcomes).toMatchObject([
    { resultId: invalidated.resultId, status: 'invalidated', effectiveScore: null, reasonCode: 'CONTROL_CHANGED' }
  ])
  const retry = outcome(owner, 1, false, 100, {
    status: 'unscored',
    effective_score: null,
    case_verdict: 'unscored',
    reason_code: 'JUDGE_UNPARSED'
  })
  expect(api.readExpectedOutcomes(db, owner.planId, { dimension: 'retrieval', currentCases, now: 5 }).outcomes).toMatchObject([
    { resultId: retry.resultId, status: 'unscored', rawScore: 1, effectiveScore: null, reasonCode: 'JUDGE_UNPARSED' }
  ])
})

it('identifies the newest scoring retry on the same completed execution when no valid result exists', async () => {
  const api = await import('../evalMatrix'),
    owner = seed(),
    runId = row('eval_runs', {
      eval_plan_id: owner.planId,
      parser_version: 'fixture',
      metric_version: 'fixture-v1',
      status: 'running',
      budget: '{}',
      updated_at: 1,
      result_kind: 'engineering_fixture',
      control_hash: hash,
      rubric_hash: hash
    }),
    executionId = row('eval_execution_attempts', {
      run_id: runId,
      matrix_cell_id: owner.cellId,
      attempt: 1,
      status: 'complete',
      trace_refs: '[]'
    })
  row('eval_scoring_attempts', {
    execution_attempt_id: executionId,
    attempt: 1,
    judge_type: 'deterministic',
    judge_profile: '{}',
    metric_version: 'fixture-v1',
    status: 'failed',
    rubric_hash: hash,
    expires_at: 2
  })
  const retry = row('eval_scoring_attempts', {
    execution_attempt_id: executionId,
    attempt: 2,
    judge_type: 'deterministic',
    judge_profile: '{}',
    metric_version: 'fixture-v1',
    status: 'pending',
    rubric_hash: hash,
    expires_at: 100
  })
  expect(
    api.readExpectedOutcomes(db, owner.planId, {
      dimension: 'retrieval',
      currentCases: new Map([[owner.caseId, { availability: 'available', reasonCode: null }]]),
      now: 5
    }).outcomes
  ).toMatchObject([
    { resultId: null, scoringAttemptId: retry, executionAttemptId: executionId, status: 'unscored', reasonCode: 'SCORING_NOT_COMPLETED' }
  ])
})

it.each([64, 65, 68, 69])(
  'preserves predecessor rows byte-for-byte across migration %i without inventing provenance and remains idempotent',
  (target) => {
    const folder = mkdtempSync(join(tmpdir(), 'jiwei-eval-0063-'))
    try {
      mkdirSync(join(folder, 'meta'))
      const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < target)
      writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`))
      db.close()
      open()
      migrate(drizzle(db), { migrationsFolder: folder })
      const owner = seed(true),
        result = outcome(owner, 0, true)
      const tables = [
          'eval_plans',
          'eval_expected_matrix',
          'eval_runs',
          'eval_execution_attempts',
          'eval_scoring_attempts',
          'eval_case_results'
        ],
        before = Object.fromEntries(
          tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[]])
        ),
        guards = db
          .prepare(
            "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('eval_plans','eval_case_results') ORDER BY name"
          )
          .all()
      validateRagStorageUpgrade(db)
      migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
      for (const table of tables) {
        const after = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[]
        expect(after.map((value) => Object.fromEntries(Object.keys(before[table][0]).map((key) => [key, value[key]])))).toEqual(
          before[table]
        )
      }
      expect(db.prepare('SELECT result_kind,rubric_hash,control_hash FROM eval_case_results WHERE id=?').get(result.resultId)).toEqual({
        result_kind: null,
        rubric_hash: null,
        control_hash: null
      })
      for (const guard of guards as { name: string; sql: string }[])
        expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(guard.name)).toEqual({ sql: guard.sql })
      const after = db.prepare('SELECT * FROM eval_case_results').all()
      migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
      expect(db.prepare('SELECT * FROM eval_case_results').all()).toEqual(after)
      expect(() => db.prepare('UPDATE eval_plans SET repetitions=2 WHERE id=?').run(owner.planId)).toThrow()
      expect(() => db.prepare('UPDATE eval_case_results SET raw_score=1 WHERE id=?').run(result.resultId)).toThrow()
      expect(db.pragma('foreign_key_check')).toEqual([])
      expect(db.pragma('quick_check')).toEqual([{ quick_check: 'ok' }])
      validateRagStorageUpgrade(db)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }
)
