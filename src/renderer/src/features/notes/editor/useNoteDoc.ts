import { takeInboxDocument } from '../../inbox/documents'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import { api } from '@/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import { invalidate } from '@/lib/queries'
import { createPendingNoteEdits, noteEditorSaves } from './pendingEdits'

const PUSH_DELAY = 400
const TITLE_DELAY = 500
const REMOTE = 'remote'
const noteTitles = createPendingNoteEdits<string>()
const noteUpdates = createPendingNoteEdits<Uint8Array>()

/**
 * 加载笔记的 Yjs 文档，并把本地编辑以增量形式推送到主进程。
 * 退出、切换笔记、窗口关闭前都会立即推送剩余增量。
 */
export function useNoteDoc(noteId: string) {
  const [ydoc, setYdoc] = useState<Y.Doc | null>(null)
  const [saving, setSaving] = useState(false)
  const qc = useQueryClient()
  const titleTimer = useRef<number | undefined>(undefined)
  const titles = useMemo(
    () =>
      noteTitles(noteId, async (edits) => {
        await api.notes.update(noteId, { title: edits[edits.length - 1] })
        invalidate(qc, 'notes', 'note')
      }),
    [noteId, qc]
  )
  const flushTitle = useCallback(() => {
    window.clearTimeout(titleTimer.current)
    return titles.flush()
  }, [titles])
  const editTitle = (title: string): void => {
    titles.add(title)
    window.clearTimeout(titleTimer.current)
    titleTimer.current = window.setTimeout(() => void flushTitle().catch(reportSaveError), TITLE_DELAY)
  }

  useEffect(() => {
    let disposed = false
    const doc = takeInboxDocument(noteId) ?? new Y.Doc()
    const updates = noteUpdates(noteId, async (edits) => {
      await api.notes.pushUpdate(noteId, edits.length === 1 ? edits[0] : Y.mergeUpdates(edits))
    })
    let timer: number | undefined

    const push = async (): Promise<void> => {
      window.clearTimeout(timer)
      await updates.flush()
      if (!disposed) setSaving(false)
    }
    const flush = async (): Promise<void> => {
      const completed = await Promise.allSettled([push(), flushTitle()])
      for (const result of completed) if (result.status === 'rejected') throw result.reason
    }

    const onUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === REMOTE) return
      updates.add(update)
      setSaving(true)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void push().catch(reportSaveError), PUSH_DELAY)
    }

    void api.notes.loadDoc(noteId).then((state) => {
      if (disposed) return
      Y.applyUpdate(doc, state, REMOTE)
      doc.on('update', onUpdate)
      setYdoc(doc)
    })

    const offRemote = window.jiweiEvents.on('docs:updated', ({ noteId: id, update }) => {
      if (id === noteId) Y.applyUpdate(doc, update, REMOTE)
    })
    const closeEditor = noteEditorSaves.register(() => updates.pending() || titles.pending(), flush)
    const onUnload = (): void => void flush().catch(reportSaveError)
    window.addEventListener('beforeunload', onUnload)

    return () => {
      disposed = true
      offRemote()
      window.removeEventListener('beforeunload', onUnload)
      void closeEditor()
        .catch(reportSaveError)
        .finally(() => doc.destroy())
      doc.off('update', onUpdate)
      setYdoc(null)
    }
  }, [noteId, flushTitle, titles])

  return { ydoc, saving, editTitle, flushTitle }
}

function reportSaveError(error: unknown): void {
  console.error('[note] save failed', error)
}
