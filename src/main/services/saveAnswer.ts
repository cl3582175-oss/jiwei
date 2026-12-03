import { conversationAttachmentIds, protectProposalAttachments, protectProposalEvidence } from './attachmentDerived'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { sources } from '../db/schema'
import { createNote, getNote } from './notes'
import { createProposal } from './proposals'
import { markdownToNodes } from '../lib/markdown'
import { getSettings } from './settings'
import { fmtTime } from '@shared/context'
import { SaveAnswerSchema, type SaveAnswer } from '@shared/schemas'
import { stripCites } from '@shared/answer'
import { chatStorage } from './ai/chatStorage'
import { attachmentHistoryReadable, canReadSource } from './attachmentsAccess'
import { canUseNote, privateAttachmentsOf } from './notePrivacy'
import { messageEvidenceDependencies, captureRootMetadataDependencies, mergeEvidenceDependencies } from './ai/evidenceDependencies'
import { currentRepresentationVault } from './ai/requestReader'
import { createKnowledgeAccess } from './knowledgeHealth/access'
import { payloadHash } from '../db/derivedPayloads'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import { v7 as uuidv7 } from 'uuid'
import type { PageEvidenceInput } from './browser/pageEvidence'

// 「存入笔记」：就地提问的答案写成康奈尔笔记的一行——线索 = 问题，笔记 = 答案 + 出处链接。
// 这是用户主动的操作，以“自动应用”的提案写入：保留 AI 来源标记与撤销，又无需再逐条确认。

/** 资料出处链接：jiwei://source/<id>?seg=<片段>&page=<页>&t=<秒> */
export function sourceHref(sourceId: string, a?: SaveAnswer['anchor']): string {
  const q = new URLSearchParams()
  if (a?.ownerId) q.set('seg', a.ownerId)
  if (a?.page) q.set('page', String(a.page))
  if (a?.t) q.set('t', String(Math.floor(a.t[0])))
  const qs = q.toString()
  return `jiwei://source/${sourceId}${qs ? `?${qs}` : ''}`
}

/** The second argument is a main-owned frozen-input producer, never an IPC
 * graph declaration. Ordinary/legacy callers retain their existing unknowns. */
export function saveAnswer(
  input: SaveAnswer,
  captured?: PageEvidenceInput & { receipt?: unknown }
): { noteId: string; created: boolean; proposalId: string } {
  const effects: (() => void)[] = [],
    result = getSqlite().transaction(() => saveAnswerBound(input, (effect) => effects.push(effect), captured))()
  for (const effect of effects) effect()
  return result
}

function saveAnswerBound(
  input: SaveAnswer,
  afterCommit: (effect: () => void) => void,
  captured?: PageEvidenceInput & { receipt?: unknown }
): { noteId: string; created: boolean; proposalId: string } {
  input = SaveAnswerSchema.parse(input)
  // Resolve the actual owned reply before any note/proposal mutation. A readable
  // legacy conversation does not restore a newer memory-only message after close.
  const storage = chatStorage()
  let attachmentIds: string[] = []
  let evidenceDependencies: EvidenceDependencyGraph | null = captured?.graph ?? null
  if (captured) {
    if (captured.opened.connection !== storage.connection || input.conversationId || input.messageId)
      throw new Error('SAVE_ANSWER_INPUT_UNAVAILABLE')
    captured.assertCurrent()
  }
  if (input.conversationId && input.messageId) {
    storage.requireConversation(input.conversationId)
    const reply = storage.message(input.messageId)
    if (!reply || reply.conversationId !== input.conversationId || reply.role !== 'assistant' || reply.status !== 'done')
      throw new Error('CHAT_SESSION_UNAVAILABLE')
    evidenceDependencies = messageEvidenceDependencies(reply.context, reply.id, storage.connection)
    if (!evidenceDependencies || evidenceDependencies.artifactRef !== reply.id)
      evidenceDependencies = { artifactRef: uuidv7(), dependencies: [], completeness: 'legacy_unknown' }
    const family = new Set([reply.id])
    const owners = new Set<string>()
    for (const id of family) {
      const message = storage.message(id)
      if (!message) throw new Error('CHAT_SESSION_UNAVAILABLE')
      const conversation = storage.requireConversation(message.conversationId)
      owners.add(conversation.id)
      if (!attachmentHistoryReadable(message.context, conversation.id, storage.connection, 'explicit_local_save'))
        throw new Error('SAVE_ANSWER_INPUT_UNAVAILABLE')
      const context = message.context ? JSON.parse(message.context) : {}
      for (const sourceId of context.projectPrivateSourceIds ?? [])
        if (!canReadSource(sourceId, conversation.id, storage.connection)) throw new Error('SAVE_ANSWER_INPUT_UNAVAILABLE')
      for (const noteId of context.attachmentNotes ?? []) {
        if (!canUseNote(noteId, conversation.id, storage.connection)) throw new Error('SAVE_ANSWER_INPUT_UNAVAILABLE')
        attachmentIds.push(...privateAttachmentsOf(noteId, storage.connection))
      }
      const anchor = conversation.anchor ? JSON.parse(conversation.anchor) : null
      if (anchor?.parentType === 'message') family.add(anchor.parentId)
    }
    attachmentIds = [...new Set([...attachmentIds, ...conversationAttachmentIds(input.conversationId, storage.connection)])]
    for (const id of [...attachmentIds, ...(input.sourceId ? [input.sourceId] : [])])
      if (![...owners].some((owner) => canReadSource(id, owner, storage.connection))) throw new Error('SAVE_ANSWER_INPUT_UNAVAILABLE')
    input = SaveAnswerSchema.parse({ ...input, answer: stripCites(reply.content), model: reply.model ?? undefined })
  }
  const zh = getSettings().language.startsWith('zh')
  const src = input.sourceId
    ? getDb().select({ title: sources.title }).from(sources).where(eq(sources.id, input.sourceId)).get()
    : undefined
  let noteId = input.noteId
  let created = false
  if (!noteId || !getNote(noteId)) {
    noteId = createNote({ title: src ? (zh ? `《${src.title}》学习笔记` : `Notes on ${src.title}`) : '' }).id
    created = true
  }
  const body = markdownToNodes(input.answer)
  if (src && input.sourceId) {
    const a = input.anchor
    const where = a?.t ? ` · ${fmtTime(a.t[0])}` : a?.page ? (zh ? ` · 第 ${a.page} 页` : ` · p.${a.page}`) : ''
    body.push({
      type: 'paragraph',
      content: [
        { type: 'text', text: zh ? '出处：' : 'Source: ' },
        { type: 'text', text: `《${src.title}》${where}`, marks: [{ type: 'link', attrs: { href: sourceHref(input.sourceId, a) } }] }
      ]
    })
  }
  const proposal = createProposal(
    {
      noteId,
      title: zh ? '存入笔记' : 'Save to note',
      ops: [{ op: 'insert_row', afterRowId: null, cue: input.cue.trim() ? markdownToNodes(input.cue) : [], body }],
      model: input.model,
      sources: input.anchor?.ownerId && input.anchor.parentType === 'source' ? [{ type: 'segment', id: input.anchor.ownerId }] : undefined,
      auto: true
    },
    afterCommit
  )
  protectProposalAttachments(proposal.id, [...attachmentIds, ...(input.sourceId ? [input.sourceId] : [])], afterCommit)
  if (src && input.sourceId) {
    const opened = currentRepresentationVault(),
      rootRef = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: input.sourceId },
      authorizationContext = createKnowledgeAccess(storage.connection, opened.vaultId).authorize({
        rootRef,
        conversationId: input.conversationId ?? null,
        purpose: 'local_preview',
        sink: { type: 'local' }
      })
    if (opened.connection !== storage.connection || authorizationContext.decision !== 'allowed')
      throw new Error('SAVE_ANSWER_INPUT_UNAVAILABLE')
    evidenceDependencies = mergeEvidenceDependencies(proposal.id, [
      evidenceDependencies,
      captureRootMetadataDependencies(
        opened,
        uuidv7(),
        rootRef,
        { title: src.title, href: sourceHref(input.sourceId, input.anchor) },
        input.conversationId ?? null
      )
    ])
  }
  if (evidenceDependencies) protectProposalEvidence(proposal.id, evidenceDependencies, afterCommit)
  if (captured?.receipt) {
    const row = getSqlite().prepare('SELECT ops FROM proposals WHERE id=?').get(proposal.id) as { ops: string }
    getSqlite()
      .prepare('UPDATE proposals SET ops=? WHERE id=?')
      .run(
        JSON.stringify({
          ...JSON.parse(row.ops),
          browserCapture: captured.receipt,
          browserCapturePayloadHash: payloadHash(
            JSON.stringify({ noteId, cue: input.cue, answer: input.answer, receipt: captured.receipt })
          )
        }),
        proposal.id
      )
  }
  return { noteId, created, proposalId: proposal.id }
}
