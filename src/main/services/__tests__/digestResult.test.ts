import { expect, it } from 'vitest'
import { f, settle, source, start } from './digestFixture'

it('参数错误在创建笔记和调度模型前永久拒绝', async () => {
  await source(false)
  const { startDigest } = await import('../digest')
  expect(() => startDigest({ sourceId: 'source', task: 'invalid' as never, providerId: 'controlled', model: 'controlled' })).toThrow(
    'Invalid digest parameters'
  )
  expect(f.calls).toHaveLength(0)
})

it('运行中目标策略改变使旧读取会话失效，不再迟到交付', async () => {
  await source(false)
  const { createNote, updateNote } = await import('../notes')
  const original = createNote({ title: 'Original' }).id
  f.beforeOutput = (_prompt, map) => {
    if (!map) updateNote(original, { aiExcluded: true })
  }
  const { jobId } = await start(original)
  const result = await settle(jobId)
  expect(result.status).toBe('failed')
  expect(result.error).toBe('DIGEST_POLICY_CHANGED')
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
  expect(f.events.find((e) => e.name === 'digest:done')).toBeUndefined()
})

it('发起时目标已锁定则确认卡片提示，并改为新笔记', async () => {
  await source(false)
  const { createNote } = await import('../notes')
  const original = createNote({ title: 'Locked', userAiExcluded: true }).id
  const { describeDigest } = await import('../digest')
  expect(
    describeDigest(
      { sourceId: 'source', noteId: original, conversationId: 'own', task: 'summary', providerId: 'controlled', model: 'controlled' },
      true
    ).detail
  ).toContain('目标笔记现在不能由 AI 写入，结果会放进一篇新笔记。')
  const { jobId, noteId } = await start(original)
  expect(noteId).not.toBe(original)
  {
    const outcome = await settle(jobId)
    expect(outcome.status, outcome.error ?? '').toBe('done')
  }
  expect(f.sql!.prepare('SELECT note_id FROM proposals').get()).toEqual({ note_id: noteId })
})

it('运行中目标删除撤销读取会话且零迟到提案', async () => {
  await source(false)
  const { createNote, trashNote } = await import('../notes')
  const original = createNote({ title: 'Deleted target' }).id
  f.beforeOutput = (_prompt, map) => {
    if (!map) trashNote(original)
  }
  const { jobId } = await start(original)
  const outcome = await settle(jobId)
  expect(outcome.status).toBe('failed')
  expect(outcome.error).toBe('DIGEST_POLICY_CHANGED')
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('源资料中途撤销时不保存结果，永久失败不再整任务重试', async () => {
  await source(false)
  f.beforeOutput = (_prompt, map) => {
    if (!map) f.sql!.exec("UPDATE sources SET ai_excluded=1 WHERE id='source'")
  }
  const { jobId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  expect(f.sql!.prepare('SELECT attempts FROM jobs WHERE id=?').get(jobId)).toEqual({ attempts: 1 })
  expect(f.sql!.prepare('SELECT count(*) AS n FROM proposals').get()).toEqual({ n: 0 })
})
