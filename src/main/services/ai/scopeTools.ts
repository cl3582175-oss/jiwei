import { canReadSource } from '../attachmentsAccess'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb } from '../../db'
import { sources } from '../../db/schema'
import type { ToolMeta } from '../agent/wrap'
import { describeDigest, sourceOutline, sourceSize, startDigest, type DigestInput } from '../digest'
import type { DigestHandoff } from '../digestHandoff'
import { type RequestReadSession } from './requestReadSession'
import { digestView } from '../digestRead'
import { evidenceCoverageForModel } from './evidenceReader'
import { createStructuredReadStart } from './structuredRead'
import { webOriginEvidence, type WebOrigin } from '@shared/retrieval'

// 范围（v0.7.6）：用户没说清楚要整理哪部分时先问；整份资料交给后台分批整理，而不是读开头几页就当作全书。

export const ASK_USER = 'ask_user'

function readable(id: string, zh: boolean, conversationId: string | null = null): { title: string; webOrigin: WebOrigin | null } {
  const r = getDb()
    .select({ title: sources.title, aiExcluded: sources.aiExcluded, deletedAt: sources.deletedAt, webOrigin: sources.webOrigin })
    .from(sources)
    .where(eq(sources.id, id))
    .get()
  if (!r || r.deletedAt) throw new Error(zh ? `没有 ID 为 ${id} 的资料` : `No source ${id}`)
  if (!canReadSource(id, conversationId)) throw new Error(zh ? '用户设置了这份资料不给 AI' : 'Source excluded from AI')
  return r
}

export function buildScopeTools(
  zh: boolean,
  chat: {
    providerId: string
    model: string
    conversationId?: string
    sourceIds?: string[]
    readSession?: RequestReadSession
    onDigestScheduled?: (receipt: DigestHandoff, toolCallId: string) => void
    onDigestPreparing?: () => void
  }
): { tools: ToolSet; meta: Record<string, ToolMeta> } {
  const permitted = (id: string, allowUnread = false) => {
    if (chat.sourceIds && !chat.sourceIds.includes(id)) throw new Error('Source is outside the selected scope')
    if (!chat.readSession) throw new Error('DIGEST_READ_SESSION_REQUIRED')
    if (!chat.readSession.domainRoots.some((root) => root.entityType === 'source' && root.entityId === id))
      throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
    const selected =
      allowUnread &&
      !chat.readSession.bindings.some((binding) => binding.rootRef.entityType === 'source' && binding.rootRef.entityId === id)
        ? null
        : digestView({ sourceId: id }, chat.readSession)
    const current = readable(id, zh, chat.conversationId ?? null)
    return { ...current, title: selected?.title ?? current.title }
  }
  const digestInput = (i: Record<string, unknown>): DigestInput => ({
    sourceId: String(i.sourceId ?? ''),
    task: (i.task as DigestInput['task']) ?? 'mindmap',
    fromPage: typeof i.fromPage === 'number' ? i.fromPage : undefined,
    toPage: typeof i.toPage === 'number' ? i.toPage : undefined,
    noteId: typeof i.noteId === 'string' ? i.noteId : null,
    conversationId: chat.conversationId ?? null,
    providerId: chat.providerId,
    model: chat.model
  })
  const tools: ToolSet = {
    [ASK_USER]: tool({
      description: zh
        ? '向用户提一个选择题（界面上显示为可点的选项），用于范围或意图不明确时，例如“要为哪部分做导图：当前页 / 第 3 章 / 整份资料”。调用后本轮结束，等用户选择。不要用它问可以自己判断的事。'
        : 'Ask the user a multiple-choice question (shown as clickable options) when scope or intent is unclear, e.g. which part to map. The turn ends after calling it. Do not ask what you can decide yourself.',
      inputSchema: z.object({
        question: z.string().min(1).max(200),
        options: z.array(z.string().min(1).max(60)).min(2).max(5)
      }),
      execute: async () =>
        zh
          ? '已在界面上把选项展示给用户。本轮到此结束：用一句话复述问题即可，等用户选择后再继续。'
          : 'Options shown to the user. End this turn with the question in one sentence and wait.'
    }),
    source_outline: tool({
      description: zh
        ? '只查看资料规模与已识别目录，不代表已读正文。返回绑定本轮版本的readStart及章节from位置；调用source_read时复制readStart，按章节from替换其from。from是从0开始的文字单元位置，不是字符偏移或页码。'
        : 'Inspect source size and declared headings without reading their bodies. Copy readStart to source_read, replacing from with a heading’s from when needed. from is a zero-based selected text unit index, not a character offset or page number.',
      inputSchema: z.object({ sourceId: z.string().max(64) }),
      execute: async ({ sourceId }) => {
        const src = permitted(sourceId, true)
        const size = sourceSize(sourceId, chat.readSession!)
        const outline = size.segments === null ? [] : sourceOutline(sourceId, chat.readSession!)
        return [
          JSON.stringify({
            basis: 'available_selected_text',
            readingState: 'metadata_only',
            size,
            readStart:
              size.segments === null
                ? null
                : {
                    sourceId,
                    ...createStructuredReadStart(chat.readSession!, {
                      vaultId: chat.readSession!.vaultId,
                      entityType: 'source',
                      entityId: sourceId
                    })
                  },
            coverage: size.segments === null ? null : evidenceCoverageForModel(digestView({ sourceId }, chat.readSession!))
          }),
          ...(src.webOrigin ? [webOriginEvidence(src.webOrigin, zh)] : []),
          zh
            ? `《${src.title}》本轮所选输入：${size.segments === null ? '文字单元数量未知' : `${size.segments} 个文字单元`}、已知可用约 ${Math.round(size.availableChars / 1000)} 千字符${size.chars === null ? '，总字符数未知' : ''}${size.pages ? `、最大已知页码 ${size.pages}` : ''}。范围明确的阅读/总结使用 source_read 按原生范围或 next 继续读取；用户要求后台整理并保存为笔记提案时使用 source_digest，按原政策确认费用。`
            : `"${src.title}": ${size.segments === null ? 'unknown unit count' : `${size.segments} selected text units`}, ~${Math.round(size.availableChars / 1000)}k available characters${size.chars === null ? '; total characters unknown' : ''}${size.pages ? `; highest known page ${size.pages}` : ''}. For a specified reading/summary scope, continue with source_read native ranges or next. Use source_digest for a requested background note proposal with cost confirmation.`,
          outline.length
            ? (zh ? '章节（from为文字单元位置，合并readStart读取）：\n' : 'Chapters (from is a unit index; merge with readStart):\n') +
              outline.map((o) => `- ${o.title} · from=${o.readFrom}${o.page ? ` · p.${o.page}` : ''}`).join('\n')
            : zh
              ? '没有识别出章节标题。'
              : 'No chapter headings detected.'
        ].join('\n')
      }
    }),
    source_digest: tool({
      description: zh
        ? '用户要求后台整理并保存到笔记时，把整份资料或页码范围分批读完，整理成思维导图 / 总结 / 康奈尔提纲提案（noteId 不填则新建一篇）。先请用户确认预计费用；未读内容必须如实说明。'
        : 'Read a whole source or page range in the background and create a mind map / summary / Cornell outline proposal in a note (new note if noteId is empty) when the user requests that saved output. The user confirms estimated cost first.',
      inputSchema: z.object({
        sourceId: z.string().max(64),
        task: z.enum(['mindmap', 'summary', 'outline']),
        fromPage: z.number().int().min(1).optional(),
        toPage: z.number().int().min(1).optional(),
        noteId: z.string().max(64).optional()
      }),
      execute: async (input, options) => {
        permitted(input.sourceId)
        const request = digestInput(input)
        const { handoff } = chat.onDigestPreparing
          ? startDigest(request, chat.readSession!, chat.onDigestPreparing)
          : startDigest(request, chat.readSession!)
        chat.onDigestScheduled?.(handoff, options.toolCallId)
        return handoff.message(zh)
      }
    })
  }
  const meta: Record<string, ToolMeta> = {
    [ASK_USER]: { level: 'read' },
    source_outline: { level: 'read', untrusted: true, preserveDataResult: true },
    source_digest: {
      level: 'write',
      confirm: true,
      describe: (i) => {
        permitted(String(i.sourceId ?? ''))
        return describeDigest(digestInput(i), zh, chat.readSession!)
      },
      check: (i) => {
        try {
          permitted(String(i.sourceId ?? ''))
          return null
        } catch (e) {
          return e instanceof Error ? e.message : String(e)
        }
      }
    }
  }
  return { tools, meta }
}
