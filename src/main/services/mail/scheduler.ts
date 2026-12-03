import { and, eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { mailSeen, meta } from '../../db/schema'
import { listTasks, queueTriggeredTask, taskBusy } from '../tasks/service'
import { pollMail } from './imap'
import { captureMailAccountOwner } from './accounts'
import { getSettings } from '../settings'
import { beginTaskTriggerObservation } from '../tasks/triggerEvidence'

/** 同一账户只推进一次游标，先扇出到所有匹配任务，再提交游标，避免首个任务消费其他任务的邮件。 */
export async function checkMailTriggers(now: number): Promise<void> {
  if (getSettings().tasks.paused) return
  const db = getDb(),
    connection = getSqlite(),
    currentOwner = () => getDb() === db && getSqlite() === connection && connection.open
  const grouped = new Map<string, ReturnType<typeof listTasks>>()
  for (const t of listTasks())
    if (t.enabled && t.trigger.type === 'mail') grouped.set(t.trigger.accountId, [...(grouped.get(t.trigger.accountId) ?? []), t])
  for (const [accountId, tasks] of grouped) {
    if (!currentOwner() || getSettings().tasks.paused) return
    const key = `mail.poll:${accountId}`,
      last = Number(db.select().from(meta).where(eq(meta.key, key)).get()?.value ?? 0)
    if (now - last < 300000) continue
    // 手动运行尚未结束时不丢弃增量批次，留给下一次轮询。
    if (tasks.some((t) => taskBusy(t.id))) continue
    const matching = () => listTasks().filter((t) => t.enabled && t.trigger.type === 'mail' && t.trigger.accountId === accountId),
      fingerprint = (values: typeof tasks) =>
        JSON.stringify(values.map((t) => [t.id, t.trigger]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))),
      expected = fingerprint(tasks)
    let account: ReturnType<typeof captureMailAccountOwner> | undefined
    const assertCurrent = () => {
      if (!currentOwner() || getSettings().tasks.paused || fingerprint(matching()) !== expected || !account)
        throw new Error('MAIL_TRIGGER_OWNER_CHANGED')
      account.assertCurrent()
    }
    try {
      account = captureMailAccountOwner(accountId)
      assertCurrent()
      const observations = new Map(tasks.map((task) => [task.id, beginTaskTriggerObservation(task.id)]))
      const old = db
        .select()
        .from(mailSeen)
        .where(and(eq(mailSeen.accountId, accountId), eq(mailSeen.mailbox, 'INBOX')))
        .get()
      const observedGuard = () => {
          assertCurrent()
          for (const input of observations.values()) input.assertCurrent()
        },
        batch = await pollMail(accountId, old?.uidValidity ?? null, old?.lastUid ?? 0, observedGuard)
      // 网络等待期间也可能启动手动任务；再次检查后再同步扇出和提交游标。
      observedGuard()
      const current = matching()
      if (current.some((t) => taskBusy(t.id))) continue
      const effects: (() => void)[] = []
      db.transaction(() => {
        observedGuard()
        for (const t of current) {
          if (t.trigger.type !== 'mail') continue
          const trigger = t.trigger,
            matches = batch.mails.filter(
              (m) =>
                (!trigger.from || m.from.toLowerCase().includes(trigger.from.toLowerCase())) &&
                (!trigger.subjectContains || m.subject.toLowerCase().includes(trigger.subjectContains.toLowerCase()))
            )
          const info = { type: 'mail', accountId, mailIds: matches.map((m) => m.id) }
          if (
            matches.length &&
            !queueTriggeredTask(t.id, info, false, observations.get(t.id)!.finish(info), (effect) => effects.push(effect))
          )
            throw new Error('Mail trigger was not accepted')
        }
        db.insert(mailSeen)
          .values({ accountId, mailbox: 'INBOX', uidValidity: batch.validity, lastUid: batch.lastUid })
          .onConflictDoUpdate({
            target: [mailSeen.accountId, mailSeen.mailbox],
            set: { uidValidity: batch.validity, lastUid: batch.lastUid }
          })
          .run()
      })
      for (const effect of effects) effect()
    } catch {
      // 账号状态保存通用错误；下一次五分钟轮询再尝试，不把认证错误写进日志。
    }
    try {
      assertCurrent()
    } catch {
      continue
    }
    db.insert(meta)
      .values({ key, value: String(now) })
      .onConflictDoUpdate({ target: meta.key, set: { value: String(now) } })
      .run()
  }
}
