import { app } from 'electron'
import { eq } from 'drizzle-orm'
import type Database from 'better-sqlite3'
import { getDb } from '../../db'
import { sources } from '../../db/schema'
import { getSettings } from '../settings'

import { assertReadableUrlIn, isExcludedSourceUrlIn } from './pagePolicyRead'
export { PagePolicyError } from './pagePolicyRead'

/** 只查URL与排除标记，不读取正文、片段或素材；每次重查以立即响应隐私变化。 */
export function isExcludedSourceUrl(value: string, connection?: Database.Database): boolean {
  return isExcludedSourceUrlIn(value, () =>
    connection
      ? (connection.prepare('SELECT url FROM sources WHERE ai_excluded=1').all() as { url: string | null }[])
      : getDb().select({ url: sources.url }).from(sources).where(eq(sources.aiExcluded, true)).all()
  )
}
export function assertReadableUrl(value: string, connection?: Database.Database): void {
  assertReadableUrlIn(value, {
    allowLocalFixture: !app.isPackaged && process.env.JIWEI_TEST_NETWORK === '1',
    blockedSites: () => getSettings(connection).browser?.aiBlockedSites ?? [],
    isExcludedSourceUrl: (url) => isExcludedSourceUrl(url, connection)
  })
}
