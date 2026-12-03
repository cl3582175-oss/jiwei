import { expect, it } from 'vitest'
import type { ReexecutionContext } from '../../src/shared/knowledgeHealth'
import { immutableChatTraceObservation } from './knowledgeHealthTraceClient'

function observation() {
  const reexecutionContext: ReexecutionContext = {
    state: 'ready',
    request: null,
    reasonCodes: [],
    answer: { state: 'blocked', modelTarget: null, reasonCodes: ['MODEL_TARGET_REQUIRED'] },
    externalStateReproduced: false
  }
  return {
    publicView: { state: 'available', captureState: 'partial', reexecutionContext },
    publicList: { items: [{ id: 'retained-run' }] },
    replay: { state: 'available', retention: 'persistent', payload: { evidenceHash: 'original-hash' } },
    citationLedger: { entries: [{ n: 1, retired: false }] },
    ledgerBodies: [{ n: 1, contentHash: 'original-hash', sentText: 'Original retained text' }],
    formalSendMembers: [{ n: 1, sendState: 'accepted', contentHash: 'original-hash' }]
  }
}

it('compares retained trace evidence independently of a freshly configured answer action', () => {
  const initial = observation(),
    configured = structuredClone(initial)
  configured.publicView.reexecutionContext.answer = {
    state: 'available',
    modelTarget: { providerId: 'configured-provider', model: 'deepseek-flash', effort: 'off' },
    reasonCodes: []
  }
  expect(immutableChatTraceObservation(configured)).toEqual(immutableChatTraceObservation(initial))
  expect(configured.publicView.reexecutionContext.answer.modelTarget?.providerId).toBe('configured-provider')
  expect(initial.publicView.reexecutionContext.answer).toEqual({
    state: 'blocked',
    modelTarget: null,
    reasonCodes: ['MODEL_TARGET_REQUIRED']
  })
})

it.each([
  [
    'public authorization state',
    (value: ReturnType<typeof observation>): void => {
      value.publicView.state = 'restricted'
    }
  ],
  [
    'public capture state',
    (value: ReturnType<typeof observation>): void => {
      value.publicView.captureState = 'not_collected'
    }
  ],
  [
    'reexecution permission',
    (value: ReturnType<typeof observation>): void => {
      value.publicView.reexecutionContext.state = 'blocked'
    }
  ],
  [
    'reexecution scope reason',
    (value: ReturnType<typeof observation>): void => {
      value.publicView.reexecutionContext.reasonCodes.push('RESTRICTED')
    }
  ],
  [
    'public run membership',
    (value: ReturnType<typeof observation>): void => {
      value.publicList.items[0].id = 'different-run'
    }
  ],
  [
    'retention',
    (value: ReturnType<typeof observation>): void => {
      value.replay.retention = 'ephemeral'
    }
  ],
  [
    'snapshot hash',
    (value: ReturnType<typeof observation>): void => {
      value.replay.payload.evidenceHash = 'changed-hash'
    }
  ],
  [
    'ledger retirement',
    (value: ReturnType<typeof observation>): void => {
      value.citationLedger.entries[0].retired = true
    }
  ],
  [
    'retained body',
    (value: ReturnType<typeof observation>): void => {
      value.ledgerBodies[0].sentText = 'Changed retained text'
    }
  ],
  [
    'physical send membership',
    (value: ReturnType<typeof observation>): void => {
      value.formalSendMembers[0].sendState = 'rejected'
    }
  ]
] as const)('still detects a changed %s while separating the live answer action', (_label, mutate) => {
  const initial = observation(),
    changed = structuredClone(initial)
  mutate(changed)
  expect(immutableChatTraceObservation(changed)).not.toEqual(immutableChatTraceObservation(initial))
})

it('preserves the absence of public replay and action metadata', () => {
  expect(immutableChatTraceObservation({ publicView: null, retainedPayloads: 0 })).toEqual({ publicView: null, retainedPayloads: 0 })
  expect(immutableChatTraceObservation({ publicView: { state: 'restricted' }, retainedPayloads: 0 })).toEqual({
    publicView: { state: 'restricted' },
    retainedPayloads: 0
  })
})
