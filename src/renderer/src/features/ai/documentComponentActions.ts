import {
  DOCUMENT_COMPONENT_ERROR_CODES,
  type DocumentComponentEngine,
  type DocumentComponentErrorCode,
  type DocumentComponentResult
} from '@shared/documentComponents'

export function documentComponentErrorCode(error: unknown): DocumentComponentErrorCode {
  const text = error instanceof Error ? error.message : ''
  return (DOCUMENT_COMPONENT_ERROR_CODES as readonly string[]).includes(text)
    ? (text as DocumentComponentErrorCode)
    : 'COMPONENT_INSTALL_FAILED'
}

/** UI gestures retain only job ids. Folder authority stays in the native picker. */
export function createDocumentComponentActions(
  bridge: {
    install(engine: DocumentComponentEngine): Promise<DocumentComponentResult<{ jobId: string | null }>>
    cancel(jobId: string): Promise<DocumentComponentResult<void>>
  },
  effects: { changed(): void; queued(jobId: string): void; error(code: DocumentComponentErrorCode): void }
) {
  async function act<T>(operation: () => Promise<DocumentComponentResult<T>>, accepted?: (value: T) => void): Promise<void> {
    try {
      const result = await operation()
      if (result.ok) accepted?.(result.data)
      else effects.error(documentComponentErrorCode(new Error(result.reasonCode)))
    } catch (error) {
      effects.error(documentComponentErrorCode(error))
    } finally {
      effects.changed()
    }
  }
  return {
    install: (engine: DocumentComponentEngine) =>
      act(
        () => bridge.install(engine),
        ({ jobId }) => {
          if (jobId) effects.queued(jobId)
        }
      ),
    cancel: (jobId: string) => act(() => bridge.cancel(jobId))
  }
}

/** A terminal install event should cause one real probe, not idle hash polling. */
export function watchDocumentComponentJobs(
  subscribe: (changed: (event: { ids: string[] }) => void) => () => void,
  knownJobs: () => ReadonlySet<string>,
  changed: () => void
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const off = subscribe(({ ids }) => {
    if (!ids.some((id) => knownJobs().has(id)) || timer) return
    timer = setTimeout(() => {
      timer = undefined
      changed()
    }, 150)
  })
  return () => {
    off()
    clearTimeout(timer)
  }
}
