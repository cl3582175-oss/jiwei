import { expect, it } from 'vitest'
import { f, settle, source, start } from './digestFixture'
import { replaceSegments } from '../segments'
import { tableSegments } from '../parsers/ooxml'
import { noteHasPrivateAttachments } from '../attachmentDerived'
import { PermanentJobError, listJobs } from '../jobs'

it('isolates the actual result note before the first model request, including failure', async () => {
  await source()
  f.sql!.prepare("UPDATE sources SET title='SECRET-ATTACHMENT-TITLE' WHERE id='source'").run()
  replaceSegments('source', [{ kind: 'text', text: 'SECRET-ATTACHMENT-BODY', locator: {} }])
  f.beforeOutput = () => {
    throw new PermanentJobError('Controlled model failure')
  }
  const { jobId, noteId } = await start()
  expect(f.sql!.prepare('SELECT ai_excluded FROM notes WHERE id=?').get(noteId)).toEqual({ ai_excluded: 1 })
  expect(noteHasPrivateAttachments(noteId)).toBe(true)
  expect(listJobs().find((j) => j.id === jobId)?.title).toBe('整理《对话附件》为总结')
  expect((await settle(jobId)).error).toBe('DIGEST_OPERATION_FAILED')
  expect(noteHasPrivateAttachments(noteId)).toBe(true)
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('reads authorized row250 and long code tails through the real queued digest', async () => {
  await source()
  replaceSegments('source', [
    ...tableSegments('Sheet', [
      { row: 1, cells: ['value'] },
      ...Array.from({ length: 300 }, (_, i) => ({ row: i + 2, cells: [i === 249 ? 'ROW250-SELECTED-TAIL' : `row${i}`] }))
    ]),
    { kind: 'code', text: 'x'.repeat(18000) + 'CODE-SELECTED-TAIL', locator: {} }
  ])
  const { jobId, noteId } = await start()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  expect(f.calls.join('\n')).toContain('ROW250-SELECTED-TAIL')
  expect(f.calls.join('\n')).toContain('CODE-SELECTED-TAIL')
  expect(noteHasPrivateAttachments(noteId)).toBe(true)
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals WHERE note_id=?').get(noteId)).toEqual({ n: 1 })
})
