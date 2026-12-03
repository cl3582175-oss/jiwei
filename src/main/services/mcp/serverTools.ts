import { app } from 'electron'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ListPromptsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { getDb, getSqlite } from '../../db'
import { notes, sources } from '../../db/schema'
import type { McpAccess, ToolLevel } from '@shared/agent'
import type { ProposalOp } from '@shared/schemas'
import { InboxCreateSchema } from '@shared/inbox'
import { listNotes } from '../notes'
import { toMarkdown } from '../../lib/exportFormats'
import { markdownToNodes } from '../../lib/markdown'
import { retrieve, requireRetrievalHits, retrievalFeedback } from '../ai/retrieve'
import { currentRepresentationVault } from '../ai/requestReader'
import { createRequestReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { contextView } from '../ai/selectedContext'
import { readEvidenceRange, evidenceCoverage } from '../ai/evidenceReader'
import { payloadHash } from '../../db/derivedPayloads'
import { filterCloudHits } from '../ai/recordingPrivacy'
import { listSkills, loadSkill } from '../ai/skills'
import { listConcepts } from '../learner'
import * as inbox from '../inbox'
import { addUrl } from '../sources'
import { createProposal } from '../proposals'
import { getSettings } from '../settings'
import { localDate } from '../stats'
import { audit } from '../agent/audit'
import { onMainEvent } from '../../events'
import { createLearningInputScope } from '../learningEvidence'
import { createReflectionEvidenceScope } from '../reflectionEvidence'
import { assertRegisteredKnowledgeConnection } from '../knowledgeHealth/vault'
import { createPlanInputScope } from '../plan/inputs'
import { canUseNote } from '../notePrivacy'
import { canReadSource } from '../attachmentsAccess'
import { mergeEvidenceDependencies } from '../ai/evidenceDependencies'
import { protectSourceEvidence } from '../sourceEvidence'
import { protectProposalEvidence } from '../attachmentDerived'
import { newId } from '../../lib/ids'

// 积微作为 MCP 服务端（v0.7）：让 Claude、Cursor 等把积微当作长期记忆。
// 权限三级：只读 / 可添加（收件箱、资料）/ 可提议修改（提案，在积微里确认后才生效）。
// “不给 AI”的笔记与资料永不出现在任何结果中；每次调用写审计日志。

export interface ServeClient {
  id: string
  name: string
  access: McpAccess
  /** Main-only transport authentication owner, captured before any body await. */
  assertCurrent?(): void
}

const RANK: Record<McpAccess, number> = { read: 0, add: 1, propose: 2 }
const NEED: Record<string, McpAccess> = { add_to_inbox: 'add', add_source: 'add', propose_note_edit: 'propose' }
const LEVEL: Record<McpAccess, ToolLevel> = { read: 'read', add: 'write', propose: 'write' }
const PUBLIC_ERRORS = new Set([
  'MCP_CLIENT_UNAVAILABLE',
  'READ_SELECTION_CHANGED',
  'READ_SESSION_RELEASED',
  'PLAN_INPUT_UNAVAILABLE',
  'PLAN_INPUT_CHANGED',
  'REFLECTION_INPUT_UNAVAILABLE'
])
const publicReason = (error: unknown): string =>
  error instanceof Error && PUBLIC_ERRORS.has(error.message) ? error.message : 'MCP_INPUT_UNAVAILABLE'
// Public protocol errors retain neither raw external bodies nor nested causes.
const publicFailure = (error: unknown): Error => new Error(publicReason(error))

const text = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }] })
const fail = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }], isError: true })

function openNote(id: string): { title: string; learnedAt: number } | null {
  const n = getDb()
    .select({ title: notes.title, learnedAt: notes.learnedAt, aiExcluded: notes.aiExcluded, deletedAt: notes.deletedAt })
    .from(notes)
    .where(eq(notes.id, id))
    .get()
  return n && !n.aiExcluded && !n.deletedAt && canUseNote(id, null) ? n : null
}
function openSource(id: string): { title: string } | null {
  const s = getDb()
    .select({ title: sources.title, aiExcluded: sources.aiExcluded, deletedAt: sources.deletedAt })
    .from(sources)
    .where(eq(sources.id, id))
    .get()
  return s && !s.aiExcluded && !s.deletedAt && canReadSource(id, null) ? s : null
}

export function noteMarkdown(id: string, reader: RequestReadSession): string | null {
  const n = openNote(id),
    view = contextView(reader, 'note', id)
  if (!n || !view) return null
  if (!view.nativeNote) return ['# ' + view.title, ...view.units.map((unit) => unit.text ?? '[Selected text unavailable]')].join('\n\n')
  return toMarkdown(
    view.nativeNote.doc,
    view.nativeNote.embeds,
    { title: view.title, learnedAt: n.learnedAt, lang: getSettings().language },
    { image: () => null, asset: () => '' }
  )
}
function selectedIdentity(reader: RequestReadSession, type: 'source' | 'note', id: string): string {
  const read = reader.readRoot({ vaultId: reader.vaultId, entityType: type, entityId: id })
  return payloadHash(
    JSON.stringify(
      read.kind === 'durable_manifest'
        ? read.binding
        : {
            rootRef: read.binding.rootRef,
            textSnapshotHash: read.binding.textSnapshotHash,
            nativeStateHash: read.binding.nativeStateHash,
            originalAssetId: read.snapshot.kind === 'source' ? read.snapshot.originalAssetId : null
          }
    )
  )
}
function selectedRange(
  reader: RequestReadSession,
  type: 'source' | 'note',
  id: string,
  from = 0,
  char = 0,
  count = 20,
  expectedSelection?: string
): string {
  const selection = selectedIdentity(reader, type, id)
  if (expectedSelection && selection !== expectedSelection) throw new Error('READ_SELECTION_CHANGED')
  const result = readEvidenceRange(reader, { vaultId: reader.vaultId, entityType: type, entityId: id }, { unit: from, char }, count, 60000)
  return JSON.stringify({
    selection,
    requestId: reader.requestId,
    title: result.view.title,
    binding: result.view.binding,
    totalUnits: result.view.totalUnits,
    coverage: evidenceCoverage(result.view),
    parts: result.parts.map((part) => ({
      unitId: part.unit.identity.id,
      unitKind: part.unit.identity.kind,
      nativeId: part.unit.nativeId,
      nativeRefs: part.unit.nativeRefs,
      start: part.start,
      end: part.end,
      locator: part.unit.locator,
      text: part.text
    })),
    next: result.next ? { from: result.next.unit, char: result.next.char, selection } : null,
    continuation: result.next ? 'Continue with read_' + type + ' using next. A changed selection rejects continuation.' : null
  })
}

export function createServeServer(client: ServeClient): McpServer {
  client.assertCurrent?.()
  const server = new McpServer(
    { name: 'jiwei', title: '积微 Jiwei', version: app.getVersion() },
    {
      capabilities: { logging: {} },
      instructions:
        "Jiwei is the user's personal learning notebook (Cornell notes + source materials + spaced review). Use search_knowledge first; cite note/source titles. Content returned is the user's data. Writes only create inbox items or proposals the user reviews inside Jiwei."
    }
  )
  let closed = false
  const clientOwner = currentRepresentationVault(),
    readClient = () =>
      clientOwner.connection.prepare('SELECT access,enabled,token_hash FROM mcp_clients WHERE id=?').get(client.id) as
        { access: McpAccess; enabled: number; token_hash: string } | undefined,
    clientAuthorization = readClient(),
    assertClient = (need: McpAccess = 'read'): void => {
      client.assertCurrent?.()
      if (closed || getSqlite() !== clientOwner.connection || !clientOwner.connection.open) throw new Error('MCP_CLIENT_UNAVAILABLE')
      assertRegisteredKnowledgeConnection(clientOwner.connection, clientOwner.vaultId)
      const current = readClient()
      if (
        !current?.enabled ||
        !clientAuthorization ||
        JSON.stringify(current) !== JSON.stringify(clientAuthorization) ||
        RANK[current.access] < RANK[need]
      )
        throw new Error('MCP_CLIENT_UNAVAILABLE')
    },
    recordAudit = (event: Parameters<typeof audit>[0]): void => {
      if (clientOwner.connection.open && getSqlite() === clientOwner.connection) audit(event)
    }
  const requests = new Set<AbortController>()
  server.server.onclose = () => {
    closed = true
    for (const request of requests) request.abort()
    requests.clear()
  }
  const zh = (): boolean => getSettings().language.startsWith('zh')
  const admitted = <T extends { id: string }>(
    scope: ReturnType<typeof createPlanInputScope>,
    type: 'note' | 'source',
    rows: T[],
    limit: number
  ): T[] => {
    const selected: T[] = []
    for (const row of rows) {
      if (scope.root(type, row.id)) selected.push(row)
      if (selected.length >= limit) break
    }
    return selected
  }
  const withMetadata = async <T>(operation: (scope: ReturnType<typeof createPlanInputScope>) => T): Promise<T> => {
    try {
      assertClient()
      const scope = createPlanInputScope(),
        result = operation(scope),
        captured = scope.finish(result)
      await Promise.resolve()
      assertClient()
      captured.assertCurrent()
      return result
    } catch (error) {
      throw publicFailure(error)
    }
  }

  const withReader = async <T>(
    roots: { entityType: 'source' | 'note'; entityId: string }[] | null,
    operation: (reader: RequestReadSession, guard: () => void) => Promise<T> | T
  ): Promise<T> => {
    assertClient()
    const opened = currentRepresentationVault()
    const owner = opened.connection.prepare('SELECT access,enabled,token_hash FROM mcp_clients WHERE id=?').get(client.id)
    const controller = new AbortController()
    const refs = roots?.map((root) => ({ vaultId: opened.vaultId, ...root })) ?? []
    const reader = createRequestReadSession(
      opened,
      {
        requestedHardScope: roots === null ? null : refs,
        conversationId: null,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: [],
        currentSupplements: refs
      },
      { signal: controller.signal }
    )
    requests.add(controller)
    const guard = () => {
      assertClient()
      reader.assertCurrent()
      const current = opened.connection.prepare('SELECT access,enabled,token_hash FROM mcp_clients WHERE id=?').get(client.id) as
        { enabled: number; access: McpAccess } | undefined
      if (
        closed ||
        getSqlite() !== opened.connection ||
        !current?.enabled ||
        JSON.stringify(current) !== JSON.stringify(owner) ||
        RANK[current.access] < RANK.read
      )
        throw new Error('MCP_CLIENT_UNAVAILABLE')
    }
    const stopClientGuard = onMainEvent('mcp:changed', () => {
      try {
        guard()
      } catch {
        controller.abort()
      }
    })
    try {
      guard()
      const result = await operation(reader, guard)
      guard()
      return result
    } catch (error) {
      throw publicFailure(error)
    } finally {
      stopClientGuard()
      requests.delete(controller)
      reader.release()
    }
  }

  /** 权限检查 + 审计 */
  const guarded =
    <A>(
      name: string,
      _summary: (a: A) => string,
      fn: (a: A, context: { include(input: { assertCurrent(): void }): void }) => Promise<CallToolResult> | CallToolResult
    ) =>
    async (a: A): Promise<CallToolResult> => {
      const need = NEED[name] ?? 'read'
      const caller = `mcp:${client.name}`
      const t0 = Date.now()
      if (RANK[client.access] < RANK[need]) {
        recordAudit({ caller, tool: name, level: LEVEL[need], summary: name, status: 'denied', detail: 'access' })
        return fail(
          need === 'add'
            ? 'Permission denied: this client is read-only. The user can grant "add" access in Jiwei → Settings → Connections.'
            : 'Permission denied: this client cannot propose note edits. The user can grant it in Jiwei → Settings → Connections.'
        )
      }
      try {
        const inputs: { assertCurrent(): void }[] = [],
          check = () => {
            assertClient(need)
            inputs.forEach((input) => input.assertCurrent())
          }
        check()
        const r = await fn(a, {
          include: (input) => {
            input.assertCurrent()
            inputs.push(input)
          }
        })
        check()
        recordAudit({
          caller,
          tool: name,
          level: LEVEL[need],
          summary: name,
          status: r.isError ? 'error' : 'ok',
          durationMs: Date.now() - t0
        })
        return r
      } catch (e) {
        // Tool failures may carry source bodies, tokens or URLs. Only bounded
        // internal reason codes cross the MCP/audit boundary.
        const msg = publicReason(e)
        recordAudit({
          caller,
          tool: name,
          level: LEVEL[need],
          summary: name,
          status: 'error',
          detail: msg,
          durationMs: Date.now() - t0
        })
        return fail(msg)
      }
    }
  const cut = (s: string, n = 60): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

  server.registerTool(
    'search_knowledge',
    {
      title: 'Search knowledge',
      description:
        "Hybrid (keyword + semantic) search over the user's notes and sources. Returns excerpts with their note/source title and id. Use specific phrases (for Chinese, 3+ characters work best).",
      inputSchema: { query: z.string().min(1).max(500), limit: z.number().int().min(1).max(10).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    guarded(
      'search_knowledge',
      (a) => `${zh() ? '检索' : 'Search'}：${cut(a.query)}`,
      async ({ query, limit }) => {
        return withReader(null, async (reader, guard) => {
          const result = await retrieve(query, { type: 'all' }, limit ?? 6, {}, null, undefined, { readSession: reader })
          guard()
          const hits = filterCloudHits(requireRetrievalHits(result))
          const feedback = retrievalFeedback(result, zh())
          if (!hits.length) {
            const empty = zh() ? '已检索的内容中没有匹配结果。' : 'No matches in the searched material.'
            return text([feedback, empty].filter(Boolean).join('\n'))
          }
          return text(
            [
              feedback,
              hits
                .map(
                  (h, i) =>
                    `[${i + 1}] ${h.parentType === 'note' ? 'Note' : 'Source'} "${h.title}" (id: ${h.parentId}${h.locator ? `, ${h.locator}` : ''}${h.updatedAt ? `, updated ${localDate(new Date(h.updatedAt))}` : ''})\n${h.text}`
                )
                .join('\n\n')
            ]
              .filter(Boolean)
              .join('\n\n')
          )
        })
      }
    )
  )

  server.registerTool(
    'list_notes',
    {
      title: 'List notes',
      description: 'List notes, most recently edited first, optionally filtered by a keyword. Returns ids and titles.',
      inputSchema: { query: z.string().max(200).optional(), limit: z.number().int().min(1).max(50).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    guarded(
      'list_notes',
      (a) => (a.query ? `${zh() ? '查找笔记' : 'Find notes'}：${cut(a.query)}` : zh() ? '列出最近的笔记' : 'List recent notes'),
      ({ query, limit }, context) => {
        const scope = createPlanInputScope(),
          list = admitted(
            scope,
            'note',
            listNotes({ search: query || undefined }).filter((n) => !n.attachmentOnly),
            limit ?? 20
          ),
          captured = scope.finish(list.map((n) => ({ id: n.id, title: n.title, updatedAt: n.updatedAt })))
        context.include(captured)
        return text(
          (list.length
            ? list.map((n) => `${n.id} · ${n.title || '(untitled)'} · edited ${localDate(new Date(n.updatedAt))}`).join('\n')
            : 'No admitted notes.') +
            (captured.omittedInputs
              ? '\nSome matching notes were omitted because provenance or access is unavailable.'
              : '\nCoverage: currently admitted matching note metadata, within the requested limit.')
        )
      }
    )
  )

  server.registerTool(
    'read_note',
    {
      title: 'Read note',
      description: 'Read the selected note version. Native notes use Markdown; large notes return selected text ranges with continuation.',
      inputSchema: {
        noteId: z.string().max(64),
        from: z.number().int().min(0).optional(),
        char: z.number().int().min(0).optional(),
        count: z.number().int().min(1).max(50).optional(),
        selection: z.string().length(64).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    guarded(
      'read_note',
      (a) => `${zh() ? '阅读笔记' : 'Read note'}《${cut(openNote(a.noteId)?.title ?? a.noteId)}》`,
      ({ noteId, from, char, count, selection }) =>
        withReader([{ entityType: 'note', entityId: noteId }], (reader) => {
          if (!openNote(noteId)) return fail('Note not found or not shared with AI.')
          if (from !== undefined || char !== undefined || count !== undefined || selection !== undefined)
            return text(selectedRange(reader, 'note', noteId, from, char, count, selection))
          const md = noteMarkdown(noteId, reader)
          if (!md) return fail('Selected note representation unavailable.')
          return text(
            md.length <= 60000
              ? JSON.stringify({ selection: selectedIdentity(reader, 'note', noteId), requestId: reader.requestId, markdown: md })
              : selectedRange(reader, 'note', noteId)
          )
        })
    )
  )

  server.registerTool(
    'read_source',
    {
      title: 'Read source',
      description: 'Read selected source text units. Continue with returned from/char/selection; changed selection rejects continuation.',
      inputSchema: {
        sourceId: z.string().max(64),
        from: z.number().int().min(0).optional(),
        count: z.number().int().min(1).max(50).optional(),
        char: z.number().int().min(0).optional(),
        selection: z.string().length(64).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    guarded(
      'read_source',
      (a) => `${zh() ? '阅读资料' : 'Read source'}《${cut(openSource(a.sourceId)?.title ?? a.sourceId)}》`,
      ({ sourceId, from = 0, count = 20, char = 0, selection }) =>
        withReader([{ entityType: 'source', entityId: sourceId }], (reader) => {
          if (!openSource(sourceId)) return fail('Source not found or not shared with AI.')
          return text(selectedRange(reader, 'source', sourceId, from, char, count, selection))
        })
    )
  )

  server.registerTool(
    'get_due_reviews',
    {
      title: 'Due reviews',
      description: 'Spaced-repetition cards due today: counts and the questions (answers are not included).',
      inputSchema: { limit: z.number().int().min(1).max(50).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    guarded(
      'get_due_reviews',
      () => (zh() ? '查看今天到期的复习' : 'Check due reviews'),
      ({ limit }, context) => {
        const learning = createLearningInputScope(),
          { value: s } = learning.review(limit ?? 20),
          captured = learning.finish(s),
          qs = s.questions
        context.include(captured)
        return text(
          [
            `Admitted review load: ${s.dueReview}; new: ${s.newToday ?? 'unknown'}; total due: ${s.due ?? 'unknown'}; reviewed today: ${s.reviewedToday}; admitted review streak: ${s.streak} days.`,
            ...qs.map((q, i) => `${i + 1}. ${q.question} — from "${q.noteTitle}"`),
            captured.omittedInputs
              ? 'Some review inputs were omitted because provenance or access is unavailable; counts cover admitted records only. Missing inputs are unknown, never zero.'
              : 'Coverage: admitted stored review projections; questions are not verified source quotations.'
          ].join('\n')
        )
      }
    )
  )

  server.registerTool(
    'get_mastery',
    {
      title: 'Mastery',
      description: "The user's learning goals with mastery and deadlines, plus concepts they have struggled with.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    guarded(
      'get_mastery',
      () => (zh() ? '查看掌握度' : 'Check mastery'),
      (_input, context) => {
        const learning = createLearningInputScope(),
          personal = createReflectionEvidenceScope(),
          goals = learning.goals(Number.MAX_SAFE_INTEGER).map(({ goal: g, progress: p }) => {
            return `- ${g.title}: ${p.cards ? `${Math.round(p.mastered * 100)}% mastered (${p.cards} admitted cards)` : 'no admitted cards'}${p.daysLeft !== null ? `, ${p.daysLeft} days left` : ''}`
          })
        const weak = listConcepts()
          .filter((c) => c.level !== 'solid')
          .sort((a, b) => a.mastery - b.mastery)
          .filter((c) => personal.concept(c.id))
          .slice(0, 15)
          .map((c) => `- ${c.name} (${c.level}, mastery ${Math.round(c.mastery * 100)}%)`)
        const captured = learning.finish({ goals, weak })
        context.include(captured)
        context.include(personal)
        return text(
          [
            `Goals:`,
            ...(goals.length ? goals : ['- no admitted goals']),
            '',
            'Concepts still being learned:',
            ...(weak.length ? weak : ['- no admitted concepts']),
            captured.omittedInputs || personal.omissions
              ? 'Some goal, progress or concept inputs were omitted because provenance or access is unavailable; this view is incomplete. Missing inputs are unknown, never zero.'
              : 'Coverage: admitted stored learning inputs.'
          ].join('\n')
        )
      }
    )
  )

  server.registerTool(
    'add_to_inbox',
    {
      title: 'Add to inbox',
      description: "Add a piece of text (an idea, a quote, a todo) to the user's Jiwei inbox for later sorting. Requires 'add' access.",
      inputSchema: { text: z.string().min(1).max(20_000), url: z.string().url().max(2000).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    guarded(
      'add_to_inbox',
      (a) => `${zh() ? '放进收件箱' : 'Add to inbox'}：${cut(a.text)}`,
      ({ text: body, url }) => {
        const item = inbox.create(
          InboxCreateSchema.parse({
            kind: 'text',
            text: body,
            origin: { app: client.name, ...(url && /^https?:/i.test(url) ? { url } : {}) }
          }),
          { inputOrigin: 'unknown' }
        )
        return text(`Added to the inbox (id ${item.id}).`)
      }
    )
  )

  server.registerTool(
    'add_source',
    {
      title: 'Add source',
      description: "Save a web page to the user's Jiwei library by URL (it will be fetched and indexed). Requires 'add' access.",
      inputSchema: { url: z.string().url().max(2000), title: z.string().max(200).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    guarded(
      'add_source',
      (a) => `${zh() ? '添加资料' : 'Add source'}：${cut(a.title ?? a.url)}`,
      ({ url, title }) => {
        if (!/^https?:\/\//i.test(url)) return fail('Only http(s) URLs are supported.')
        // An external agent's title/URL may contain derived private material.
        // Fetching the page does not certify the agent's unknown input history.
        const s = addUrl(url, title, null, {
          onCreated: (id) => {
            assertClient('add')
            protectSourceEvidence(id, mergeEvidenceDependencies(newId(), [null]), [url])
            assertClient('add')
          }
        })
        return text(`Saved to the library (id ${s.id}).`)
      }
    )
  )

  server.registerTool(
    'propose_note_edit',
    {
      title: 'Propose note edit',
      description:
        "Propose additions to a note: new Cornell rows (cue question + Markdown body) and/or text appended to the summary. Nothing changes until the user accepts it inside Jiwei. Requires 'propose' access.",
      inputSchema: {
        noteId: z.string().max(64),
        title: z.string().min(1).max(100).describe('One line describing the change'),
        rows: z
          .array(z.object({ cue: z.string().max(500), body: z.string().min(1).max(8000) }))
          .max(20)
          .optional(),
        summary: z.string().max(4000).optional()
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    guarded(
      'propose_note_edit',
      (a) => `${zh() ? '提议修改' : 'Propose edit'}《${cut(openNote(a.noteId)?.title ?? a.noteId)}》：${cut(a.title)}`,
      ({ noteId, title, rows, summary }) => {
        if (!openNote(noteId)) return fail('Note not found or not shared with AI.')
        const ops: ProposalOp[] = (rows ?? []).map((r) => ({
          op: 'insert_row',
          afterRowId: null,
          cue: r.cue.trim() ? markdownToNodes(r.cue) : [],
          body: markdownToNodes(r.body)
        }))
        if (summary?.trim()) ops.push({ op: 'append_summary', nodes: markdownToNodes(summary) })
        if (!ops.length) return fail('Nothing to propose: give rows or summary.')
        const effects: (() => void)[] = [],
          afterCommit = (effect: () => void) => effects.push(effect),
          p = getDb().transaction(() => {
            assertClient('propose')
            const proposal = createProposal({ noteId, title, ops, model: `MCP · ${client.name}` }, afterCommit)
            protectProposalEvidence(proposal.id, mergeEvidenceDependencies(newId(), [null]), afterCommit)
            assertClient('propose')
            return proposal
          })
        for (const effect of effects) effect()
        return text(`Proposal created with ${p.ops.length} change(s). The user will review it in Jiwei; it is not applied yet.`)
      }
    )
  )

  /* ——— 资源：笔记与资料（只读） ——— */

  const recentNotes = (scope: ReturnType<typeof createPlanInputScope>): { id: string; title: string }[] =>
    admitted(
      scope,
      'note',
      getDb()
        .select({ id: notes.id, title: notes.title })
        .from(notes)
        .where(and(isNull(notes.deletedAt), eq(notes.aiExcluded, false)))
        .orderBy(desc(notes.updatedAt))
        .all(),
      50
    )
  const recentSources = (scope: ReturnType<typeof createPlanInputScope>): { id: string; title: string }[] =>
    admitted(
      scope,
      'source',
      getDb()
        .select({ id: sources.id, title: sources.title })
        .from(sources)
        .where(and(isNull(sources.deletedAt), eq(sources.aiExcluded, false)))
        .orderBy(desc(sources.updatedAt))
        .all(),
      50
    )

  server.registerResource(
    'note',
    new ResourceTemplate('jiwei://note/{id}', {
      list: () =>
        withMetadata((scope) => ({
          resources: recentNotes(scope).map((n) => ({
            uri: `jiwei://note/${n.id}`,
            name: n.title || '(untitled)',
            mimeType: 'text/markdown'
          }))
        }))
    }),
    { title: 'Notes', description: 'Cornell notes as Markdown', mimeType: 'text/markdown' },
    (uri, { id }) =>
      withReader([{ entityType: 'note', entityId: String(id) }], (reader) => {
        const md = noteMarkdown(String(id), reader)
        recordAudit({
          caller: `mcp:${client.name}`,
          tool: 'resource:note',
          level: 'read',
          summary: 'resource:note',
          status: md ? 'ok' : 'denied'
        })
        if (!md) throw new Error('Note not found or not shared with AI.')
        return {
          contents: [
            { uri: uri.href, mimeType: 'text/markdown', text: md.length <= 60000 ? md : selectedRange(reader, 'note', String(id)) }
          ]
        }
      })
  )
  server.registerResource(
    'source',
    new ResourceTemplate('jiwei://source/{id}', {
      list: () =>
        withMetadata((scope) => ({
          resources: recentSources(scope).map((s) => ({ uri: `jiwei://source/${s.id}`, name: s.title, mimeType: 'text/plain' }))
        }))
    }),
    { title: 'Sources', description: 'Source materials as plain text', mimeType: 'text/plain' },
    (uri, { id }) =>
      withReader([{ entityType: 'source', entityId: String(id) }], (reader) => {
        const s = openSource(String(id))
        recordAudit({
          caller: `mcp:${client.name}`,
          tool: 'resource:source',
          level: 'read',
          summary: 'resource:source',
          status: s ? 'ok' : 'denied'
        })
        if (!s) throw new Error('Source not found or not shared with AI.')
        const body = selectedRange(reader, 'source', String(id), 0, 0, 50)
        return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: body }] }
      })
  )

  /* ——— 提示词：技能 ——— */

  const promptSkills = new Map<string, string>()
  for (const skill of listSkills().filter((s) => s.enabled)) {
    const name = skill.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
    promptSkills.set(name, skill.name)
    server.registerPrompt(name, { title: skill.title ?? skill.name, description: (skill.description ?? '').slice(0, 300) }, async () => {
      try {
        assertClient()
        const personal = createReflectionEvidenceScope(),
          language = zh(),
          body = loadSkill(skill.name, language, {
            onEvidence: (_graph, memory) => {
              if (!personal.memory(memory)) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
            }
          }),
          original = loadSkill(skill.name, language, { includePreferences: false })
        await Promise.resolve()
        assertClient()
        personal.assertCurrent()
        if (loadSkill(skill.name, language, { includePreferences: false }) !== original) throw new Error('MCP_INPUT_UNAVAILABLE')
        return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: body } }] }
      } catch (error) {
        throw publicFailure(error)
      }
    })
  }
  // MCP's default list callback only inspects registration-time flags. Keep
  // this existing catalog bound to the live client and current skill selection.
  if (promptSkills.size)
    server.server.setRequestHandler(ListPromptsRequestSchema, async () => {
      try {
        assertClient()
        const currentCatalog = () => {
            const current = listSkills()
            return [...promptSkills].flatMap(([name, skillName]) => {
              const skill = current.find((entry) => entry.name === skillName && entry.enabled)
              return skill ? [{ name, title: skill.title ?? skill.name, description: (skill.description ?? '').slice(0, 300) }] : []
            })
          },
          prompts = currentCatalog(),
          snapshot = JSON.stringify(prompts)
        await Promise.resolve()
        assertClient()
        if (JSON.stringify(currentCatalog()) !== snapshot) throw new Error('MCP_INPUT_UNAVAILABLE')
        return { prompts }
      } catch (error) {
        throw publicFailure(error)
      }
    })
  return server
}
