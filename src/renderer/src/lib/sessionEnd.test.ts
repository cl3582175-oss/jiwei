import { expect, it, vi } from 'vitest'
import { createSettingsTransition } from './settingsTransition'
import * as sessionEnd from './sessionEnd'

const request = { requestId: '00000000-0000-7000-8000-000000000001', reason: 'quit' as const }
it('keeps the typed session-exit receipt pending when retain cannot persist a real session draft, then acknowledges explicit discard', async () => {
  expect(sessionEnd.installSessionEndHandler).toBeTypeOf('function')
  const transition = createSettingsTransition(),
    receipts: string[] = [],
    reveal = vi.fn()
  let listener!: (value: typeof request) => void,
    draft = 'UNSAVED REVIEW'
  transition.register('review', {
    kind: 'manual-draft',
    dirty: () => !!draft,
    flush: async () => {},
    discard: () => {
      draft = ''
    }
  })
  const stop = sessionEnd.installSessionEndHandler(
    {
      on: (_event, cb) => {
        listener = cb
        return () => {}
      }
    },
    {
      sessionEndDone: async (value) => {
        receipts.push(value.decision)
      }
    },
    reveal,
    transition
  )
  listener(request)
  await vi.waitFor(() => expect(transition.getSnapshot().manualDecision).toBe(true))
  expect(await transition.retainManualDraft()).toBe(false)
  expect(receipts).toEqual(['pending', 'review'])
  expect(draft).toBe('UNSAVED REVIEW')
  expect(reveal).toHaveBeenCalled()
  expect(await transition.discard()).toBe(true)
  expect(receipts).toEqual(['pending', 'review', 'allow'])
  expect(draft).toBe('')
  stop()
})
it('denies the original exit if the user continues editing or replaces it with an ordinary navigation intent', async () => {
  expect(sessionEnd.installSessionEndHandler).toBeTypeOf('function')
  const transition = createSettingsTransition(),
    receipts: string[] = []
  let listener!: (value: typeof request) => void
  transition.register('review', { kind: 'manual-draft', dirty: () => true, needsLeaveDecision: () => true, flush: async () => {} })
  const stop = sessionEnd.installSessionEndHandler(
    {
      on: (_event, cb) => {
        listener = cb
        return () => {}
      }
    },
    {
      sessionEndDone: async (value) => {
        receipts.push(value.decision)
      }
    },
    () => {},
    transition
  )
  listener(request)
  await vi.waitFor(() => expect(transition.getSnapshot().manualDecision).toBe(true))
  transition.continueEditing()
  await vi.waitFor(() => expect(receipts).toEqual(['pending', 'review', 'deny']))
  listener({ ...request, requestId: '00000000-0000-7000-8000-000000000002' })
  await vi.waitFor(() => expect(transition.getSnapshot().manualDecision).toBe(true))
  await transition.request('another-page', () => {}, { preservesManualDraft: true })
  await vi.waitFor(() => expect(receipts).toEqual(['pending', 'review', 'deny', 'pending', 'review', 'deny']))
  stop()
})
