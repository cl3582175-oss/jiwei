import { describe, expect, it } from 'vitest'
import { ClaimModelJobsPageSchema } from './knowledgeClaims'

const id = '00000000-0000-7000-8000-000000000001',
  page = { cursor: null, nextCursor: null, returned: 0, pageSize: 50, byteLimited: false },
  available = { messageId: id, claimId: id, state: 'available', currentVersion: 0, jobs: [], page, reasonCodes: [] },
  unavailable = {
    ...available,
    state: 'unavailable',
    reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE',
    total: { state: 'unknown', value: null, reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE' }
  }

describe('claim model-job availability contract', () => {
  it('preserves the existing available page without inventing a count', () => {
    expect(ClaimModelJobsPageSchema.parse(available)).toEqual(available)
  })
  it('represents a missing read owner as unavailable with an explicitly unknown total', () => {
    expect(ClaimModelJobsPageSchema.parse(unavailable)).toEqual(unavailable)
  })
  it('rejects jobs, a known zero and a missing reason on an unavailable read', () => {
    for (const patch of [
      {
        jobs: [{ claimId: id, jobId: id, status: 'queued', runId: null, parentRunId: null, reasonCodes: [], imported: false }]
      },
      { total: { state: 'known', value: 0 } },
      { reasonCode: undefined },
      { total: { state: 'unknown', value: null } }
    ])
      expect(ClaimModelJobsPageSchema.safeParse({ ...unavailable, ...patch }).success).toBe(false)
  })
})
