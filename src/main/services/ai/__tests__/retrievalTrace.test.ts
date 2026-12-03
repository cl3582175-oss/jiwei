import { expect, it } from 'vitest'
import { createRetrievalTrace, type RetrievalTraceEvent } from '../retrievalTrace'

const query = {
  stage: 'query' as const,
  status: 'completed' as const,
  data: { originalQuery: '原问', issuedQuery: '原问', normalizedQuery: '原问', scopeHash: 'a'.repeat(64), planId: 'plan' }
}

it('T041 trace delivery snapshots immutable typed events per explicit request', () => {
  const events: RetrievalTraceEvent[] = []
  const trace = createRetrievalTrace('request-a', { emit: (event) => events.push(event) })!
  trace.emit(query, 2)
  query.data.issuedQuery = 'later mutation'
  const event = events[0]
  expect(event).toMatchObject({ requestId: 'request-a', sequence: 1, durationMs: 2, data: { issuedQuery: '原问' } })
  expect(Object.isFrozen(event)).toBe(true)
  expect(Object.isFrozen(event.data)).toBe(true)
  expect(trace.receipt()).toMatchObject({ captureState: 'emitted', emittedEvents: 1 })
  query.data.issuedQuery = '原问'
})

it('T041 unknown work remains distinct from an explicit not-executed declaration', () => {
  const events: RetrievalTraceEvent[] = []
  const trace = createRetrievalTrace('request-b', { emit: (event) => events.push(event) })!
  trace.emit({ stage: 'execution', status: 'unknown', data: { stages: ['read'], reasonCodes: ['HISTORICAL_NOT_COLLECTED'] } }, null)
  trace.emit({ stage: 'execution', status: 'not_executed', data: { stages: ['read'], reasonCodes: ['EMPTY_DOMAIN'] } }, 0)
  expect(events.map((event) => [event.status, event.durationMs])).toEqual([
    ['unknown', null],
    ['not_executed', 0]
  ])
})

it('T041 arbitrary body/header fields and exception text never reach a sink', () => {
  const events: RetrievalTraceEvent[] = []
  const trace = createRetrievalTrace('request-c', { emit: (event) => events.push(event) })!
  trace.emit({ ...query, data: { ...query.data, body: 'PRIVATE_BODY' } } as unknown as Parameters<typeof trace.emit>[0])
  expect(events).toEqual([])
  expect(trace.receipt()).toMatchObject({ captureState: 'not_collected', reasonCode: 'TRACE_PAYLOAD_INVALID' })
  const failed = createRetrievalTrace('request-d', {
    emit: () => {
      throw new Error('SECRET_EXCEPTION')
    }
  })!
  failed.emit(query)
  expect(JSON.stringify(failed.receipt())).not.toContain('SECRET_EXCEPTION')
  expect(failed.receipt()).toMatchObject({ captureState: 'not_collected', reasonCode: 'TRACE_SINK_FAILED', emittedEvents: 0 })
})

it('T041 disabled tracing creates no request collector or receipt', () => {
  expect(createRetrievalTrace('request-e')).toBeUndefined()
})

it('summary collection keeps measured facets and does not retain per-candidate events', () => {
  const events: RetrievalTraceEvent[] = []
  const trace = createRetrievalTrace('request-summary', { detail: 'summary', emit: (event) => events.push(event) })!
  trace.emit({ stage: 'weight', status: 'completed', data: { candidates: [] } })
  trace.emit(query)
  trace.emit({
    stage: 'selection_summary',
    status: 'completed',
    data: {
      strategyVersion: 'fixture',
      budget: 1,
      selectedCount: 1,
      facets: [{ id: 'facet', candidateCount: 2, selectedCount: 1, state: 'covered' }]
    }
  })
  expect(events.map((event) => [event.stage, event.sequence, event.detail])).toEqual([
    ['query', 1, 'summary'],
    ['selection_summary', 2, 'summary']
  ])
  expect(trace.receipt()).toMatchObject({ captureState: 'emitted', emittedEvents: 2 })
})

it('T041 an asynchronous sink cannot leave an unhandled rejection or claim successful delivery', async () => {
  const trace = createRetrievalTrace('request-f', {
    emit: async () => {
      throw new Error('UNOBSERVED_ASYNC_FAILURE')
    }
  })!
  trace.emit(query)
  await new Promise((resolve) => setImmediate(resolve))
  expect(trace.receipt()).toMatchObject({ captureState: 'not_collected', reasonCode: 'TRACE_SINK_FAILED', emittedEvents: 0 })
})
