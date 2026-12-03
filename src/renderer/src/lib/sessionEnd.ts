import { SessionEndRequestSchema, type SessionEndRequest, type SessionEndReceipt } from '@shared/sessionEnd'
import { settingsTransition, type createSettingsTransition } from './settingsTransition'

type Events = { on(event: 'app:session-end', callback: (request: SessionEndRequest) => void): () => void }
type App = { sessionEndDone(receipt: SessionEndReceipt): Promise<void> }

/** Keep the existing three-choice draft barrier open while Main waits. A
 * replaced/canceled intent sends denial; ordinary document flush cannot allow it. */
export function installSessionEndHandler(
  events: Events,
  app: App,
  reveal: () => void,
  transition: ReturnType<typeof createSettingsTransition> = settingsTransition
): () => void {
  let active: { key: string; requestId: string } | null = null
  const reply = (requestId: string, decision: SessionEndReceipt['decision']) => app.sessionEndDone({ requestId, decision })
  const deny = () => {
    const previous = active
    active = null
    if (previous) void reply(previous.requestId, 'deny').catch(() => {})
  }
  const stopState = transition.subscribe(() => {
    if (active && !transition.isCurrentIntent(active.key)) deny()
  })
  const stopEvent = events.on('app:session-end', (raw) => {
    const parsed = SessionEndRequestSchema.safeParse(raw)
    if (!parsed.success || active?.requestId === parsed.data.requestId) return
    deny()
    const request = parsed.data,
      key = `session-end:${request.requestId}`
    active = { key, requestId: request.requestId }
    void reply(request.requestId, 'pending').catch(() => {
      if (active?.requestId === request.requestId) deny()
    })
    void transition
      .request(
        key,
        async (current) => {
          if (!current() || active?.requestId !== request.requestId) return
          await reply(active.requestId, 'allow')
          if (active?.requestId === request.requestId) active = null
        },
        { sessionRetention: 'end' }
      )
      .then((done) => {
        if (!done && active?.requestId === request.requestId) {
          reveal()
          void reply(request.requestId, 'review').catch(() => {
            if (active?.requestId === request.requestId) deny()
          })
        }
      })
  })
  return () => {
    stopEvent()
    stopState()
    deny()
  }
}
