import { expect, it } from 'vitest'
import { capabilities } from '../capabilities'
import { healthInputs } from '../knowledgeHealthSchemas'

const id = '019a0000-0000-7000-8000-000000000001'
const request = {
  type: 'reexecute',
  origin: { type: 'run', originRunId: id },
  scope: { vaultId: 'vault', hardScope: null, conversationId: null, projectId: null },
  configuration: { manifestId: id, embeddingProfileId: null, modelProfileId: null, strategyHash: 'a'.repeat(64) },
  includeAnswer: false
}

it('exposes preview, confirmation and authorized status through the real bridge without AI exposure', () => {
  for (const name of ['previewWork', 'confirmWork', 'workStatus']) {
    expect(capabilities.knowledgeHealth).toHaveProperty(name)
    expect(Reflect.get(capabilities.knowledgeHealth, name).ai).toBeUndefined()
  }
})

it('accepts manifest-bound retrieval without inventing embedding or model profiles', () => {
  expect(healthInputs.previewWork.parse(request)).toEqual(request)
  expect(healthInputs.previewWork.safeParse({ ...request, allowIds: ['source'] }).success).toBe(false)
  expect(healthInputs.previewWork.safeParse({ ...request, configuration: { ...request.configuration, allowCloud: true } }).success).toBe(
    false
  )
})

it('accepts only a retained coverage identity, not caller-selected facet semantics or generation', () => {
  const origin = { type: 'coverage', originRunId: id, cellKey: 'b'.repeat(64) },
    work = { ...request, origin }
  expect(healthInputs.previewWork.parse(work)).toEqual(work)
  for (const patch of [{ query: 'replacement' }, { objectLabel: 'other' }, { field: 'other' }, { facetId: id }, { authorized: true }])
    expect(healthInputs.previewWork.safeParse({ ...work, origin: { ...origin, ...patch } }).success).toBe(false)
  expect(healthInputs.previewWork.safeParse({ ...work, includeAnswer: true }).success).toBe(false)
  expect(
    healthInputs.previewWork.safeParse({
      ...work,
      configuration: {
        ...work.configuration,
        modelTarget: { providerId: 'provider', model: 'deepseek-flash', effort: 'high' }
      }
    }).success
  ).toBe(false)
})

it('accepts an explicit answer target while rejecting forged provider permissions and unbounded target strings', () => {
  const modelTarget = { providerId: 'provider', model: 'deepseek-flash', effort: 'high' }
  const withTarget = { ...request, includeAnswer: true, configuration: { ...request.configuration, modelTarget } }
  expect(healthInputs.previewWork.safeParse(withTarget).success).toBe(true)
  for (const patch of [{ authorized: true }, { providerId: '' }, { model: 'x'.repeat(257) }, { effort: 'unknown' }]) {
    expect(
      healthInputs.previewWork.safeParse({
        ...withTarget,
        configuration: { ...withTarget.configuration, modelTarget: { ...modelTarget, ...patch } }
      }).success
    ).toBe(false)
  }
})

it('takes bounded original spans for read-only diagnosis, never a run action or caller grant', () => {
  const input = { vaultId: 'vault', runId: id, expectedSpans: [] }
  expect(healthInputs.runDetail.safeParse(input).success).toBe(true)
  expect(healthInputs.runDetail.safeParse({ ...input, expectedSpans: Array(201).fill({}) }).success).toBe(false)
  expect(healthInputs.runDetail.safeParse({ ...input, reexecute: true }).success).toBe(false)
  expect(healthInputs.runDetail.safeParse({ ...input, allowIds: ['source'] }).success).toBe(false)
})

it('reads only a domain work identity and rejects caller-selected results or access grants', () => {
  const input = { vaultId: 'vault', jobId: id }
  expect(healthInputs.workStatus.safeParse(input).success).toBe(true)
  for (const patch of [{ jobId: 'old-job' }, { vaultId: '' }, { runId: id }, { actor: 'other' }, { allowIds: ['source'] }])
    expect(healthInputs.workStatus.safeParse({ ...input, ...patch }).success).toBe(false)
})
