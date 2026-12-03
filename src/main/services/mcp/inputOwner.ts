import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { mcpServers } from '../../db/schema'
import { payloadHash } from '../../db/derivedPayloads'
import { tr } from '../../lib/messages'

/** Stable failure identity for retry handling; the displayed message contains
 * no old server text, credentials or implementation details. */
export class McpInputChangedError extends Error {
  readonly code = 'MCP_INPUT_CHANGED'
  constructor() {
    super(
      tr(
        '外部工具的配置或权限已变更，本次回答已停止。请重试。',
        'External tool configuration or permissions changed. This answer stopped; please try again.'
      )
    )
    this.name = 'McpInputChangedError'
  }
}

type Row = typeof mcpServers.$inferSelect
/** Connection and authored endpoint/credentials. OAuth token refresh is an
 * operational write by this owner; explicit disconnect/logout has its own epoch. */
export function captureMcpInputOwner(id: string, resolved?: (row: Row) => unknown) {
  const db = getDb(),
    connection = getSqlite(),
    read = () => db.select().from(mcpServers).where(eq(mcpServers.id, id)).get(),
    fingerprint = (row: Row | undefined) =>
      row &&
      payloadHash(
        JSON.stringify([
          row.id,
          row.pluginId,
          row.name,
          row.transport,
          row.command,
          row.args,
          row.cwd,
          row.url,
          row.envEnc,
          row.headersEnc,
          row.enabled,
          row.createdAt,
          resolved?.(row)
        ])
      ),
    captured = read(),
    expected = fingerprint(captured)
  if (!captured?.enabled || !connection?.open) throw new McpInputChangedError()
  return {
    snapshotHash: expected!,
    assertCurrent(): void {
      if (getDb() !== db || getSqlite() !== connection || !connection.open || fingerprint(read()) !== expected)
        throw new McpInputChangedError()
    }
  }
}
