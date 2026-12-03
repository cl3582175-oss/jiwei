/** Serialize one note's writes. A failed batch stays ahead of newer edits for the next flush. */
export function pendingEdits<T>(write: (edits: T[]) => Promise<void>) {
  let queued: T[] = []
  let writing: Promise<void> | null = null

  return {
    pending: () => queued.length > 0 || writing !== null,
    add(edit: T) {
      queued.push(edit)
    },
    async flush(): Promise<void> {
      while (writing || queued.length) {
        if (!writing) {
          const batch = queued
          queued = []
          writing = Promise.resolve()
            .then(() => write(batch))
            .catch((error) => {
              queued = batch.concat(queued)
              throw error
            })
            .finally(() => {
              writing = null
            })
        }
        await writing
      }
    }
  }
}

/** A reopened editor must join pending writes for the same note, including a failed write awaiting retry. */
export function createPendingNoteEdits<T>() {
  const queues = new Map<string, ReturnType<typeof pendingEdits<T>>>()
  return (noteId: string, write: (edits: T[]) => Promise<void>) => ({
    pending: () => queues.get(noteId)?.pending() ?? false,
    add(edit: T) {
      const queue = queues.get(noteId) ?? pendingEdits(write)
      queues.set(noteId, queue)
      queue.add(edit)
    },
    async flush() {
      const queue = queues.get(noteId)
      if (!queue) return
      await queue.flush()
      if (!queue.pending() && queues.get(noteId) === queue) queues.delete(noteId)
    }
  })
}

type EditorSave = { pending(): boolean; flush(): Promise<void>; detached: boolean }
type SaveState = 'pending' | 'saved' | 'failed'

/** A note can unmount while its last IPC write is still pending. It remains a window save owner until that write succeeds. */
export function createNoteEditorSaves() {
  const editors = new Set<EditorSave>()
  async function save(editor: EditorSave): Promise<void> {
    await editor.flush()
    if (editor.detached && !editor.pending()) editors.delete(editor)
  }
  return {
    register(pending: () => boolean, flush: () => Promise<void>) {
      const editor = { pending, flush, detached: false }
      editors.add(editor)
      return () => {
        editor.detached = true
        return save(editor)
      }
    },
    async receive(requestId: string, reply: (requestId: string, state: SaveState) => Promise<void>) {
      if (!editors.size) return
      await reply(requestId, 'pending')
      try {
        let pending = [...editors].filter((editor) => editor.pending())
        while (pending.length) {
          const results = await Promise.allSettled(pending.map(save))
          for (const result of results) if (result.status === 'rejected') throw result.reason
          pending = [...editors].filter((editor) => editor.pending())
        }
      } catch (error) {
        await reply(requestId, 'failed')
        throw error
      }
      await reply(requestId, 'saved')
    }
  }
}

export const noteEditorSaves = createNoteEditorSaves()
