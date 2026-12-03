import { expect, it, vi } from 'vitest'
import { createNoteEditorSaves, createPendingNoteEdits, pendingEdits } from '../pendingEdits'

it('drains a later batch after the active write and concurrent flushes wait for both', async () => {
  let release!: () => void
  const write = vi
    .fn(async (_edits: string[]) => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
  const edits = pendingEdits(write)
  edits.add('first')
  const first = edits.flush()
  await Promise.resolve()
  edits.add('second')
  const second = edits.flush()
  expect(write.mock.calls).toEqual([[['first']]])
  release()
  await Promise.all([first, second])
  expect(write.mock.calls).toEqual([[['first']], [['second']]])
})

it('restores failed changes in order and keeps new edits eligible for the next save', async () => {
  const write = vi.fn(async (_edits: string[]) => {}).mockRejectedValueOnce(new Error('temporary write failure'))
  const edits = pendingEdits(write)
  edits.add('older')
  const failure = edits.flush()
  edits.add('latest')
  await expect(failure).rejects.toThrow('temporary write failure')
  await edits.flush()
  expect(write.mock.calls).toEqual([[['older']], [['older', 'latest']]])
})

it('a reopened note writes its newest title after a failed write from its former editor', async () => {
  const forNote = createPendingNoteEdits<string>()
  const titles: string[] = []
  const write = vi
    .fn(async (edits: string[]) => {
      titles.push(edits[edits.length - 1])
    })
    .mockRejectedValueOnce(new Error('busy'))
  const former = forNote('same-note', write)
  former.add('first title')
  await expect(former.flush()).rejects.toThrow('busy')
  const reopened = forNote('same-note', write)
  reopened.add('last title')
  await Promise.all([reopened.flush(), former.flush()])
  expect(titles).toEqual(['last title'])
  expect(reopened.pending()).toBe(false)
})

it('waits for an unmounted editor and drains edits made in the replacement editor while waiting', async () => {
  const registry = createNoteEditorSaves()
  let release!: () => void
  const old = pendingEdits<string>(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
  )
  const leave = registry.register(old.pending, old.flush)
  old.add('detached title')
  const leaving = leave()
  const write = vi.fn(async (_batch: string[]) => {})
  const next = pendingEdits(write)
  registry.register(next.pending, next.flush)
  next.add('second title')
  const receipt = vi.fn(async (_id: string, _state: 'pending' | 'saved' | 'failed') => {})
  const saving = registry.receive('one', receipt)
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith(['second title']))
  expect(receipt.mock.calls).toEqual([['one', 'pending']])
  next.add('final title')
  release()
  await Promise.all([leaving, saving])
  expect(write.mock.calls).toEqual([[['second title']], [['final title']]])
  expect(receipt.mock.calls).toEqual([
    ['one', 'pending'],
    ['one', 'saved']
  ])
})

it('reports a failed detached write and retries the same edit on the next window flush', async () => {
  const registry = createNoteEditorSaves()
  const write = vi
    .fn(async (_batch: string[]) => {})
    .mockRejectedValueOnce(new Error('busy'))
    .mockRejectedValueOnce(new Error('disk full'))
  const edits = pendingEdits(write)
  const leave = registry.register(edits.pending, edits.flush)
  edits.add('unsaved title')
  await expect(leave()).rejects.toThrow('busy')
  const receipt = vi.fn(async (_id: string, _state: 'pending' | 'saved' | 'failed') => {})
  await expect(registry.receive('first', receipt)).rejects.toThrow('disk full')
  await registry.receive('retry', receipt)
  expect(receipt.mock.calls).toEqual([
    ['first', 'pending'],
    ['first', 'failed'],
    ['retry', 'pending'],
    ['retry', 'saved']
  ])
  expect(write).toHaveBeenLastCalledWith(['unsaved title'])
})
