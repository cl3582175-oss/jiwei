import type { ChatSearchHit } from '@shared/chatProjects'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import { getSqlite, onDatabaseClosing } from '../../db'
import { writeStreamingAssistantProgress } from '../../db/representationMetadata'
import { conversations, messages, chatProjects } from '../../db/schema'
import { ChatScopeSchema } from '@shared/schemas'
import { ProjectReaderSourceSchema } from '@shared/context'
import { CitationLedgerRetentionSchema, type CitationLedgerRetention } from '@shared/modelDiagnostics'
import { tr } from '../../lib/messages'
import { CHAT_MEMORY_ONLY_RETENTION as RETENTION, parseChatObject as object, contextFieldIds } from './chatMetadata'
import { visibleStoredConversation } from './chatStoredRead'

export type ConversationRow = typeof conversations.$inferSelect
export type MessageRow = typeof messages.$inferSelect
const owners = new WeakMap<Database.Database, ChatStorage>()
/** Only structural metadata is merged from the disk envelope. Never flush a live
 * metadata object back to SQLite: reference/report/anchor/title are content. */
function structuralMeta(raw: string | null): Record<string, unknown> {
  const value = object(raw),
    out: Record<string, unknown> = {}
  if (value.chatRetention === RETENTION) out.chatRetention = RETENTION
  if (typeof value.suppressAttachmentMemory === 'boolean') out.suppressAttachmentMemory = value.suppressAttachmentMemory
  if (Array.isArray(value.attachmentNotes) && value.attachmentNotes.every((id) => typeof id === 'string' && /^[\w-]{1,128}$/.test(id)))
    out.attachmentNotes = [...value.attachmentNotes]
  if (value.readerSource !== undefined) out.readerSource = ProjectReaderSourceSchema.parse(value.readerSource)
  const intent = value.retrievalScopeIntent as Record<string, unknown> | undefined
  if (intent?.version === 1 && (intent.origin === 'request' || intent.origin === 'legacy' || intent.origin === 'project_default')) {
    if (intent.mode === 'default' && intent.origin !== 'request')
      out.retrievalScopeIntent = { version: 1, mode: 'default', origin: intent.origin }
    if (intent.mode === 'explicit' && intent.origin !== 'project_default')
      out.retrievalScopeIntent = { version: 1, mode: 'explicit', origin: intent.origin, selection: ChatScopeSchema.parse(intent.selection) }
  }
  return out
}

function contentMeta(raw: string | null): Record<string, unknown> {
  const value = object(raw)
  for (const key of ['chatRetention', 'suppressAttachmentMemory', 'attachmentNotes', 'readerSource', 'retrievalScopeIntent'])
    delete value[key]
  return value
}

/** The actual chat content owner, bound to one opened connection. Ordinary rows
 * retain SQLite storage. Incognito rows never insert message bodies/placeholders.
 * Existing legacy private rows remain readable, but all new writes are volatile. */
export class ChatStorage {
  private readonly db
  private live = true
  private privateConversations = new Map<string, ConversationRow>()
  private privateMessages = new Map<string, MessageRow>()
  private readonly ended = new Set<string>()
  private readonly operations = new Set<{ ids: readonly string[]; controller: AbortController }>()
  private readonly outputs = new Map<string, { conversationId: string; controller: AbortController; context: string | null }>()
  constructor(readonly connection: Database.Database) {
    this.db = drizzle(connection)
  }
  isLive(): boolean {
    return this.live && this.connection.open
  }
  assertLive(): void {
    if (!this.isLive()) throw new Error('CHAT_LIFETIME_ENDED')
  }
  /** Explicit startup recovery, before any output owner starts. A persisted
   * streaming row has no surviving generator after process restart. Keep all
   * saved bytes and receipts; neither completion nor replay can be inferred. */
  recoverInterruptedOutputs(): number {
    this.assertLive()
    if (this.outputs.size) throw new Error('CHAT_OUTPUTS_ACTIVE')
    return this.db
      .update(messages)
      .set({
        status: 'error',
        error:
          'CHAT_GENERATION_INTERRUPTED: ' +
          tr(
            '应用上次退出时，本轮回答未确认完成。已保存的内容仍保留，请重试。',
            'The previous app session ended before this answer was confirmed complete. Saved content is retained; retry to continue.'
          ),
        updatedAt: Date.now()
      })
      .where(
        and(
          eq(messages.role, 'assistant'),
          eq(messages.status, 'streaming'),
          sql`${messages.conversationId} IN (SELECT ${conversations.id} FROM ${conversations} WHERE ${conversations.deletedAt} IS NULL)`
        )
      )
      .run().changes
  }
  conversation(id: string): ConversationRow | undefined {
    this.assertLive()
    if (this.ended.has(id)) return undefined
    const disk = this.db.select().from(conversations).where(eq(conversations.id, id)).get()
    if (!disk || disk.deletedAt !== null) return undefined
    return this.visibleConversation(disk)
  }
  private visibleConversation(disk: ConversationRow): ConversationRow | undefined {
    if (disk.deletedAt !== null || this.ended.has(disk.id)) return undefined
    const memory = this.privateConversations.get(disk.id)
    if (memory)
      return {
        ...disk,
        title: memory.title,
        anchor: memory.anchor,
        meta: JSON.stringify({ ...contentMeta(memory.meta), ...structuralMeta(disk.meta) })
      }
    return visibleStoredConversation(disk)
  }
  allConversations(
    filter: { kinds?: ConversationRow['kind'][]; parentId?: string; limit?: number; order?: 'updated' } = {}
  ): (ConversationRow & { lastMessageAt: number })[] {
    this.assertLive()
    const activity = sql<number>`COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id=${conversations.id}), ${conversations.createdAt})`
    // Keep persisted metadata queries bounded; merge active private envelopes
    // separately because their activity timestamps and titles exist only in memory.
    const privateIds = [...this.privateConversations.keys()]
    const hidden = [...privateIds, ...this.ended]
    const conditions = and(
      isNull(conversations.deletedAt),
      filter.kinds ? inArray(conversations.kind, filter.kinds) : undefined,
      filter.parentId !== undefined ? eq(conversations.anchorParentId, filter.parentId) : undefined,
      sql`COALESCE(json_extract(CASE WHEN json_valid(${conversations.meta}) THEN ${conversations.meta} ELSE '{}' END,'$.chatRetention'),'')<>${RETENTION}`,
      hidden.length
        ? sql`${conversations.id} NOT IN (${sql.join(
            hidden.map((id) => sql`${id}`),
            sql`,`
          )})`
        : undefined
    )
    const persisted = this.db
      .select({ conversation: conversations, lastMessageAt: activity })
      .from(conversations)
      .where(conditions)
      .orderBy(desc(filter.order === 'updated' ? conversations.updatedAt : activity), desc(conversations.createdAt), desc(conversations.id))
    const rows = (filter.limit === undefined ? persisted : persisted.limit(filter.limit)).all()
    if (privateIds.length)
      rows.push(
        ...this.db
          .select({ conversation: conversations, lastMessageAt: activity })
          .from(conversations)
          .where(
            and(
              isNull(conversations.deletedAt),
              inArray(conversations.id, privateIds),
              filter.kinds ? inArray(conversations.kind, filter.kinds) : undefined,
              filter.parentId !== undefined ? eq(conversations.anchorParentId, filter.parentId) : undefined
            )
          )
          .all()
      )
    return rows
      .flatMap(({ conversation, lastMessageAt }) => {
        const row = this.visibleConversation(conversation)
        if (!row) return []
        if (this.privateConversations.has(row.id)) {
          for (const message of this.privateMessages.values())
            if (message.conversationId === row.id) lastMessageAt = Math.max(lastMessageAt, message.createdAt)
        }
        return [{ ...row, lastMessageAt }]
      })
      .sort(
        (a, b) =>
          (filter.order === 'updated' ? b.updatedAt - a.updatedAt : b.lastMessageAt - a.lastMessageAt) ||
          b.createdAt - a.createdAt ||
          b.id.localeCompare(a.id)
      )
      .slice(0, filter.limit)
  }
  search(query: string): ChatSearchHit[] {
    this.assertLive()
    const q = query.trim(),
      folded = q.toLocaleLowerCase()
    if (!q) return []
    const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const hidden = [...this.privateConversations.keys(), ...this.ended]
    // Ordinary search stays bounded in SQL, including snippet selection. Active
    // private content is merged separately and never sent to SQLite as a parameter.
    const rows = this.connection
      .prepare(
        `SELECT c.id AS conversationId,c.title,c.project_id AS projectId,p.name AS projectName,
      COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id=c.id),c.created_at) AS lastMessageAt,
      (SELECT id FROM messages m WHERE m.conversation_id=c.id AND m.content LIKE ? ESCAPE '\\' ORDER BY created_at,rowid LIMIT 1) AS messageId
      FROM conversations c LEFT JOIN chat_projects p ON p.id=c.project_id AND p.deleted_at IS NULL
      WHERE c.deleted_at IS NULL AND c.kind IN ('chat','workspace')
      AND COALESCE(json_extract(CASE WHEN json_valid(c.meta) THEN c.meta ELSE '{}' END,'$.chatRetention'),'')<>?
      ${hidden.length ? `AND c.id NOT IN (${hidden.map(() => '?').join(',')})` : ''}
      AND (c.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND m.content LIKE ? ESCAPE '\\'))
      ORDER BY lastMessageAt DESC,c.id DESC LIMIT 50`
      )
      .all(pattern, RETENTION, ...hidden, pattern, pattern) as Omit<ChatSearchHit, 'snippet'>[]
    const results: ChatSearchHit[] = rows.map((row) => {
      const hit = row.messageId
        ? this.db.select({ content: messages.content }).from(messages).where(eq(messages.id, row.messageId)).get()
        : null
      const start = hit ? Math.max(0, hit.content.toLocaleLowerCase().indexOf(folded) - 50) : 0
      return { ...row, snippet: hit?.content.slice(start, start + 200) ?? row.title }
    })
    for (const id of this.privateConversations.keys()) {
      const row = this.conversation(id)
      if (!row || !['chat', 'workspace'].includes(row.kind)) continue
      const history = this.listMessages(id),
        hit = history.find((m) => m.content.toLocaleLowerCase().includes(folded))
      if (!hit && !row.title.toLocaleLowerCase().includes(folded)) continue
      const project = row.projectId ? this.db.select().from(chatProjects).where(eq(chatProjects.id, row.projectId)).get() : null
      const start = hit ? Math.max(0, hit.content.toLocaleLowerCase().indexOf(folded) - 50) : 0
      results.push({
        conversationId: id,
        title: row.title,
        projectId: row.projectId,
        projectName: project && !project.deletedAt ? project.name : null,
        lastMessageAt: history.at(-1)?.createdAt ?? row.createdAt,
        snippet: hit?.content.slice(start, start + 200) ?? row.title,
        messageId: hit?.id ?? null
      })
    }
    return results.sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.conversationId.localeCompare(a.conversationId)).slice(0, 50)
  }
  requireConversation(id: string): ConversationRow {
    const row = this.conversation(id)
    if (!row) throw new Error('CHAT_SESSION_UNAVAILABLE')
    return row
  }
  privateSession(id: string): boolean {
    return !!this.conversation(id)?.incognito
  }
  privateRoute(id: string): void {
    const row = this.requireConversation(id)
    if (!row.incognito || this.privateConversations.has(id)) return
    // Legacy history is not rewritten or deleted. Copy it for this lifetime only.
    this.privateConversations.set(id, row)
    for (const message of this.db.select().from(messages).where(eq(messages.conversationId, id)).all())
      this.privateMessages.set(message.id, message)
  }
  insertConversation(input: typeof conversations.$inferInsert): void {
    this.assertLive()
    if (!input.incognito) {
      this.db.insert(conversations).values(input).run()
      return
    }
    const row: ConversationRow = {
      title: '',
      projectId: null,
      scope: '{"type":"all"}',
      web: null,
      pinned: false,
      incognito: true,
      kind: 'chat',
      anchor: null,
      anchorParentId: null,
      meta: null,
      deletedAt: null,
      updatedBy: null,
      ...input
    }
    const meta = { ...structuralMeta(row.meta), chatRetention: RETENTION }
    this.db
      .insert(conversations)
      .values({
        ...row,
        title: 'Incognito session',
        anchor: null,
        meta: JSON.stringify(meta),
        scope: JSON.stringify(ChatScopeSchema.parse(JSON.parse(row.scope)))
      })
      .run()
    this.privateConversations.set(row.id, row)
  }
  updateConversation(id: string, patch: Partial<Omit<ConversationRow, 'id' | 'incognito'>>): void {
    const row = this.requireConversation(id)
    if (!row.incognito) {
      const currentPatch =
        patch.meta === undefined ? patch : { ...patch, meta: JSON.stringify({ ...object(row.meta), ...contentMeta(patch.meta) }) }
      this.db.update(conversations).set(currentPatch).where(eq(conversations.id, id)).run()
      return
    }
    this.privateRoute(id)
    const next = {
      ...row,
      ...patch,
      meta: patch.meta === undefined ? row.meta : JSON.stringify({ ...contentMeta(row.meta), ...contentMeta(patch.meta) })
    }
    const { title: _title, anchor: _anchor, meta: _meta, ...rest } = patch
    const structural: Partial<ConversationRow> = rest
    void _title
    void _anchor
    void _meta
    // Structural metadata is changed only by the existing attachment/scope owners.
    // A delayed content callback must not overwrite their newer facts, even when
    // its earlier metadata snapshot happened to contain those structural fields.
    if (Object.keys(structural).length) this.db.update(conversations).set(structural).where(eq(conversations.id, id)).run()
    this.privateConversations.set(id, next)
  }
  message(id: string): MessageRow | undefined {
    this.assertLive()
    const row = this.privateMessages.get(id) ?? this.db.select().from(messages).where(eq(messages.id, id)).get()
    if (!row || !this.conversation(row.conversationId)) return undefined
    const output = this.outputs.get(id)
    return { ...row, ...(output ? { context: output.context } : {}) }
  }
  listMessages(
    id: string,
    options: { role?: MessageRow['role']; status?: MessageRow['status']; before?: number; descending?: boolean; limit?: number } = {}
  ): MessageRow[] {
    this.requireConversation(id)
    let rows: MessageRow[]
    if (this.privateConversations.has(id)) {
      rows = [...this.privateMessages.values()]
        .filter(
          (row) =>
            row.conversationId === id &&
            (!options.role || row.role === options.role) &&
            (!options.status || row.status === options.status) &&
            (options.before === undefined || row.createdAt <= options.before)
        )
        .sort((a, b) => (options.descending ? b.createdAt - a.createdAt : a.createdAt - b.createdAt))
        .slice(0, options.limit)
    } else {
      const query = this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, id),
            options.role ? eq(messages.role, options.role) : undefined,
            options.status ? eq(messages.status, options.status) : undefined,
            options.before !== undefined ? lte(messages.createdAt, options.before) : undefined
          )
        )
        .orderBy(options.descending ? desc(messages.createdAt) : asc(messages.createdAt))
      rows = (options.limit === undefined ? query : query.limit(options.limit)).all()
    }
    return rows.map((row) => ({ ...row, ...(this.outputs.has(row.id) ? { context: this.outputs.get(row.id)!.context } : {}) }))
  }
  contexts(id: string): (string | null)[] {
    if (!this.conversation(id)) return []
    const rows = this.privateConversations.has(id)
      ? [...this.privateMessages.values()].filter((row) => row.conversationId === id)
      : this.db.select({ id: messages.id, context: messages.context }).from(messages).where(eq(messages.conversationId, id)).all()
    return rows.map((row) => (this.outputs.has(row.id) ? this.outputs.get(row.id)!.context : row.context))
  }
  messageIds(id: string): string[] {
    if (this.privateConversations.has(id))
      return [...this.privateMessages.values()].filter((row) => row.conversationId === id).map((row) => row.id)
    return this.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.conversationId, id))
      .all()
      .map((row) => row.id)
  }
  deleteConversation(id: string): void {
    this.assertLive()
    this.invalidate(id)
    this.db.delete(messages).where(eq(messages.conversationId, id)).run()
    this.db.delete(conversations).where(eq(conversations.id, id)).run()
  }
  insertMessage(input: typeof messages.$inferInsert): void {
    const conversation = this.requireConversation(input.conversationId)
    if (!conversation.incognito) {
      this.db.insert(messages).values(input).run()
      return
    }
    this.privateRoute(conversation.id)
    const row: MessageRow = {
      content: '',
      uiText: null,
      reasoning: null,
      citations: null,
      skill: null,
      steps: null,
      context: null,
      providerId: null,
      model: null,
      effort: null,
      usage: null,
      status: 'done',
      error: null,
      ...input
    }
    this.privateMessages.set(row.id, row)
  }
  updateMessage(id: string, patch: Partial<Omit<MessageRow, 'id' | 'conversationId'>>): void {
    const row = this.message(id)
    if (!row) throw new Error('CHAT_MESSAGE_UNAVAILABLE')
    const output = this.outputs.get(id)
    const persisted = { ...patch }
    // Generated provenance is visible immediately to privacy readers. Its SQL
    // commit accompanies final status; only the explicit body-free ledger seal
    // below can publish its strictly typed namespace receipt earlier.
    if (output && patch.context !== undefined) {
      output.context = patch.context
      delete persisted.context
    }
    if (this.requireConversation(row.conversationId).incognito) {
      this.privateRoute(row.conversationId)
      this.privateMessages.set(id, { ...row, ...patch })
    } else if (Object.keys(persisted).length) this.db.update(messages).set(persisted).where(eq(messages.id, id)).run()
  }
  /** Commit only this strict body-free namespace receipt alongside its formal
   * entries. Never flush volatile prompts/provenance, or any incognito context. */
  sealCitationLedgerHeader(id: string, input: CitationLedgerRetention): void {
    const header = CitationLedgerRetentionSchema.parse(input),
      row = this.message(id)
    if (!row || row.role !== 'assistant' || !this.outputAlive(id)) throw new Error('CHAT_OUTPUT_UNAVAILABLE')
    const memory = object(row.context),
      memoryTransport = object(JSON.stringify(memory.modelTransport ?? {}))
    if (!this.requireConversation(row.conversationId).incognito) {
      const disk = this.db.select({ context: messages.context }).from(messages).where(eq(messages.id, id)).get()
      if (!disk) throw new Error('CHAT_MESSAGE_UNAVAILABLE')
      const saved = object(disk.context),
        savedTransport = object(JSON.stringify(saved.modelTransport ?? {}))
      const result = this.db
        .update(messages)
        .set({ context: JSON.stringify({ ...saved, modelTransport: { ...savedTransport, citationLedger: header } }) })
        .where(eq(messages.id, id))
        .run()
      if (result.changes !== 1) throw new Error('LEDGER_HEADER_NOT_STORED')
    } else if (header.state !== 'not_retained') throw new Error('PRIVATE_LEDGER_RETENTION_FORBIDDEN')
    this.updateMessage(id, { context: JSON.stringify({ ...memory, modelTransport: { ...memoryTransport, citationLedger: header } }) })
  }
  beginOutput(id: string, controller: AbortController): () => void {
    const row = this.message(id)
    if (!row) throw new Error('CHAT_MESSAGE_UNAVAILABLE')
    this.outputs.set(id, { conversationId: row.conversationId, controller, context: row.context })
    return () => this.outputs.delete(id)
  }
  flushOutputProgress(id: string, progress: Pick<MessageRow, 'content' | 'reasoning' | 'steps' | 'updatedAt'>): void {
    const output = this.outputs.get(id)
    if (!output) throw new Error('CHAT_OUTPUT_UNAVAILABLE')
    if (this.requireConversation(output.conversationId).incognito) this.updateMessage(id, progress)
    else writeStreamingAssistantProgress(this.connection, id, progress)
  }
  finishOutput(id: string, patch: Partial<MessageRow>): void {
    const output = this.outputs.get(id)
    if (!output) throw new Error('CHAT_OUTPUT_UNAVAILABLE')
    this.outputs.delete(id)
    try {
      this.transaction(() => this.updateMessage(id, { ...patch, context: output.context }))
    } catch (error) {
      if (this.isLive()) this.outputs.set(id, output)
      throw error
    }
  }
  outputAlive(id: string): boolean {
    return this.isLive() && this.outputs.has(id) && !!this.conversation(this.outputs.get(id)!.conversationId)
  }
  operation(ids: readonly string[]): { signal: AbortSignal; guard: () => void; release: () => void } {
    this.assertLive()
    for (const id of ids) this.requireConversation(id)
    const operation = { ids: [...ids], controller: new AbortController() }
    this.operations.add(operation)
    return {
      signal: operation.controller.signal,
      guard: () => {
        operation.controller.signal.throwIfAborted()
        this.assertLive()
        for (const id of operation.ids) this.requireConversation(id)
      },
      release: () => {
        this.operations.delete(operation)
      }
    }
  }
  invalidate(id: string): void {
    this.ended.add(id)
    for (const operation of this.operations)
      if (operation.ids.includes(id)) {
        operation.controller.abort()
        this.operations.delete(operation)
      }
    for (const [mid, output] of this.outputs)
      if (output.conversationId === id) {
        output.controller.abort()
        this.outputs.delete(mid)
      }
    this.privateConversations.delete(id)
    for (const [mid, row] of this.privateMessages) if (row.conversationId === id) this.privateMessages.delete(mid)
  }
  close(): void {
    this.live = false
    for (const operation of this.operations) operation.controller.abort()
    this.operations.clear()
    for (const output of this.outputs.values()) output.controller.abort()
    this.outputs.clear()
    this.privateConversations.clear()
    this.privateMessages.clear()
  }
  transaction<T>(fn: () => T): T {
    this.assertLive()
    const conversationsBefore = new Map(this.privateConversations),
      messagesBefore = new Map(this.privateMessages)
    try {
      return this.connection.transaction(fn)()
    } catch (error) {
      this.privateConversations = conversationsBefore
      this.privateMessages = messagesBefore
      throw error
    }
  }
}
export function chatStorage(connection: Database.Database = getSqlite()): ChatStorage {
  let owner = owners.get(connection)
  if (!owner) {
    const created = new ChatStorage(connection)
    const stopClosing = onDatabaseClosing((closing) => {
      if (closing !== connection) return
      created.close()
      stopClosing()
    })
    owner = created
    owners.set(connection, owner)
  }
  owner.assertLive()
  return owner
}

/** Read current provenance from the same content owner; never a SQL-only fallback. */
export function messageContextIds(
  conversationId: string,
  field: 'attachmentSourceIds' | 'projectPrivateSourceIds' | 'attachmentNotes',
  connection: Database.Database = getSqlite()
): string[] {
  const storage = chatStorage(connection)
  if (!storage.conversation(conversationId)) return []
  return contextFieldIds(storage.contexts(conversationId), field)
}
