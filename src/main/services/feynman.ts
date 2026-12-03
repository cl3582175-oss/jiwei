import { conversationAttachmentIds, protectProposalAttachments, protectProposalEvidence } from './attachmentDerived'
import { chatStorage, type ChatStorage } from './ai/chatStorage'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, getSqlite } from '../db'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { notes } from '../db/schema'
import { nodeText } from '../lib/derive'
import { isConceptLike, normConcept } from '../lib/learner'
import { markdownToNodes } from '../lib/markdown'
import { emit } from '../events'
import type { FeynmanHome, FeynmanInfo, FeynmanReport } from '@shared/types'
import { getSettings } from './settings'
import { createNote, getNote } from './notes'
import { createProposal } from './proposals'
import { conceptsForAI, describeConcept, recordConcept, type ConceptEvidenceScope } from './learner'
import { getMemorySettings, skillPreferences, type MemoryScope } from './memory'
import { retrieve, retrievalFeedback } from './ai/retrieve'
import { readEvidenceText } from './ai/evidenceReader'
import { createRequestReadSession, type RequestReadSession } from './ai/requestReadSession'
import { currentRepresentationVault } from './ai/requestReader'
import { filterCloudHits } from './ai/recordingPrivacy'
import { listCards } from './review'
import { loadSkill } from './ai/skills'
import { structured } from './ai/structured'
import { createCitationSnapshotter, type CitationEvidenceSnapshot } from './knowledgeHealth/evidence'
import {
  captureEvidenceDependencies,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies,
  messageEvidenceDependencies
} from './ai/evidenceDependencies'
import { attachmentHistoryReadable } from './attachmentsAccess'
import { INPUT_LINEAGE_PROTOCOL, type EvidenceDependencyGraph } from '@shared/ragCore'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { asExternalData, externalDataRule } from './agent/wrap'

// 费曼练习（v0.4.1）：用户把一个概念讲给“完全不懂的学生”听，AI 按技能 feynman 追问，找出漏洞；
// 讲完后诊断：讲清楚了什么、哪里没讲清楚、哪里说错了，并给出可以补进笔记的线索问题（进入复习）。
// 设计见 docs/design/v0.4-learning-loop.md §3。

/** Practice identity/report live in meta; reference is request-local only. */
export type FeynmanMeta = FeynmanInfo & {
  reference?: string
  referenceDependencies?: EvidenceDependencyGraph
  reportId?: string
  reportVaultId?: string
  reportHash?: string
  reportDependencies?: EvidenceDependencyGraph
}

const zhUI = (): boolean => getSettings().language.startsWith('zh')
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + '…' : s)

export function parseMeta(raw: string | null): FeynmanMeta | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as FeynmanMeta
  } catch {
    return null
  }
}

export function toInfo(m: FeynmanMeta | null): FeynmanInfo | null {
  if (!m) return null
  return { concept: m.concept, noteId: m.noteId ?? null, cardId: m.cardId ?? null, report: m.report ?? null }
}

function saveMeta(conversationId: string, meta: FeynmanMeta, storage: ChatStorage = chatStorage()): void {
  storage.updateConversation(conversationId, { meta: JSON.stringify(meta), updatedAt: Date.now() })
}

/** Reference bodies are selected per request, never revived from unbound meta.reference. */
export async function ensureReference(conversationId: string, meta: FeynmanMeta, reader: RequestReadSession): Promise<FeynmanMeta> {
  const storage = chatStorage(reader.connection)
  storage.requireConversation(conversationId)
  reader.assertCurrent()
  const parts: string[] = [],
    snapshots: CitationEvidenceSnapshot[] = [],
    rootInputs: EvidenceDependencyGraph[] = [],
    capture = createCitationSnapshotter(reader)
  if (meta.noteId && reader.bindings.some((binding) => binding.rootRef.entityType === 'note' && binding.rootRef.entityId === meta.noteId)) {
    const view = readEvidenceText(reader, { vaultId: reader.vaultId, entityType: 'note', entityId: meta.noteId })
    const rows = view.nativeNote
      ? (view.nativeNote.doc.content ?? []).map(nodeText).filter((text) => text.trim())
      : view.units.flatMap((unit) => (unit.text ? [unit.text] : []))
    const key = normConcept(meta.concept),
      matches = rows.filter((text) => key.length >= 2 && normConcept(text).includes(key))
    const text = (matches.length ? matches : rows).join('\n\n')
    const allowed = filterCloudHits(
      [
        {
          parentType: 'note',
          parentId: meta.noteId,
          ownerId: '',
          title: view.title,
          text,
          locator: null,
          score: 0,
          learnedAt: null,
          updatedAt: null,
          status: null,
          origin: null
        }
      ],
      conversationId
    )
    if (allowed.length && text) {
      parts.push(`《${view.title || '无标题'}》\n${clip(text, 3000)}`)
      const artifactRef = newId(),
        rootRef = { vaultId: reader.vaultId, entityType: 'note' as const, entityId: meta.noteId },
        authorizationContext = reader.authorize(rootRef, 'semantic_judgment', { type: 'local' })
      if (authorizationContext.decision !== 'allowed') throw new Error('FEYNMAN_INPUT_UNAVAILABLE')
      // The captured document's state/owner remains known even for old anonymous
      // nodes. Record that fact without inventing a block or verified quotation.
      rootInputs.push({
        artifactRef,
        completeness: 'complete',
        inputProtocol: INPUT_LINEAGE_PROTOCOL,
        dependencies: [
          {
            id: newId(),
            artifactRef,
            parent: {
              type: 'root_metadata',
              rootRef,
              capturedMetadataHash: payloadHash(JSON.stringify({ title: view.title, binding: view.binding }))
            },
            purpose: authorizationContext.purpose,
            authorizationContext,
            policyEpoch: authorizationContext.policyEpoch,
            state: 'valid'
          }
        ]
      })
    }
  }
  const result = await retrieve(meta.concept, { type: 'all' }, 6, {}, null, undefined, { readSession: reader })
  reader.assertCurrent()
  storage.requireConversation(conversationId)
  const feedback = retrievalFeedback(result, zhUI())
  if (feedback) parts.push(feedback)
  const hits = filterCloudHits(result.hits, conversationId).filter((hit) => hit.parentId !== meta.noteId)
  let budget = 2500
  for (const hit of hits) {
    if (budget <= 0) break
    const text = `《${hit.title}》${clip(hit.text, 600)}`
    parts.push(text)
    snapshots.push(capture(hit))
    budget -= text.length
  }
  return {
    ...meta,
    reference: parts.join('\n\n---\n\n'),
    referenceDependencies: captureEvidenceDependencies(reader, newId(), snapshots, rootInputs)
  }
}

/** Local report display is independent of permission to reuse it as AI input. */
export function feynmanReportEvidence(meta: FeynmanMeta, conversationId: string | null = null): EvidenceDependencyGraph | null {
  if (!meta.report || !meta.reportId || !meta.reportVaultId || meta.reportHash !== payloadHash(JSON.stringify(meta.report))) return null
  try {
    assertRegisteredKnowledgeConnection(getSqlite(), meta.reportVaultId)
  } catch {
    return null
  }
  const context = JSON.stringify({ evidenceDependencies: meta.reportDependencies }),
    graph = messageEvidenceDependencies(context, meta.reportId, getSqlite())
  return graph && historyEvidenceDependenciesReadable(context, conversationId ?? '', getSqlite()) ? graph : null
}

/** Keep selected reference/history facts separate from the authorized skill. */
export function feynmanPrompt(
  meta: FeynmanMeta,
  zh: boolean,
  incognito = false,
  context: { memory?: MemoryScope; concept?: ConceptEvidenceScope } = {}
): { system: string; data: string; memory: string[] } {
  const known = incognito ? undefined : conceptsForAI(meta.concept, 1, context.concept)[0],
    preferences = incognito ? [] : skillPreferences('feynman', context.memory),
    memory = [
      ...(known
        ? [
            {
              source: 'feynman-learning-history',
              label: zh ? '用户之前的学习情况（不要透露）' : "User's history with it (do not reveal)",
              text: describeConcept(known, zh)
            }
          ]
        : []),
      ...(preferences.length
        ? [
            {
              source: 'skill-preferences',
              label: zh ? '用户对这个技能的偏好' : "User's preferences for this skill",
              text: preferences.map((text) => '- ' + text).join('\n')
            }
          ]
        : [])
    ].map(({ source, label, text }) => `${label}：\n${asExternalData(source, text, { maxChars: text.length, overflow: 'reject' })}`)
  return {
    system: [
      loadSkill('feynman', zh, { includePreferences: false }),
      externalDataRule(zh),
      zh ? '始终用简体中文，像聊天一样说话。' : 'Always answer in English, conversationally.'
    ].join('\n\n'),
    data: [
      `${zh ? '本次要讲的概念' : 'Concept to explain'}：\n${asExternalData('feynman-concept', meta.concept, { maxChars: meta.concept.length, overflow: 'reject' })}`,
      meta.reference
        ? `${zh ? '参考资料' : 'Reference'}：\n${asExternalData('feynman-reference', meta.reference, { maxChars: meta.reference.length, overflow: 'reject' })}`
        : zh
          ? '（没有找到参考资料，凭你对这个概念的了解判断。）'
          : '(No reference material; rely on your own knowledge.)',
      ...memory
    ].join('\n\n'),
    memory
  }
}

/* ————————————————— 讲完后的诊断 ————————————————— */

const ReportSchema = z.object({
  verdict: z.string().max(400).describe('一两句总体评价，先肯定讲清楚的部分'),
  level: z.enum(['weak', 'learning', 'solid']).describe('weak 关键处讲不清或有错；learning 大体对但有漏洞；solid 讲得清楚完整'),
  clear: z.array(z.string().max(200)).max(8).describe('讲清楚了的要点'),
  gaps: z
    .array(z.object({ point: z.string().max(200).describe('没讲清楚 / 漏掉的要点'), hint: z.string().max(300).describe('可以怎样补') }))
    .max(6),
  misconceptions: z.array(z.string().max(300)).max(5).describe('说错的地方，以及正确的说法'),
  cues: z
    .array(z.object({ question: z.string().max(120), answer: z.string().max(600) }))
    .max(5)
    .describe('针对漏洞与错误的复习问题：问题用于康奈尔线索栏，答案简明准确')
})

export async function finishFeynman(conversationId: string): Promise<FeynmanReport> {
  const storage = chatStorage()
  const conv = storage.conversation(conversationId)
  const meta = parseMeta(conv?.meta ?? null)
  if (!conv || !meta) throw new Error('Not a Feynman session')
  const zh = zhUI()
  const msgs = storage.listMessages(conversationId)
  const transcriptState = (messages: typeof msgs) =>
    payloadHash(
      JSON.stringify(messages.map((message) => [message.id, message.role, message.status, message.content, message.context, message.steps]))
    )
  const capturedTranscript = transcriptState(msgs)
  const said = msgs.filter((m) => m.role === 'user' && m.content.trim())
  if (!said.length) throw new Error(zh ? '还没有开始讲' : 'Nothing explained yet')
  const last = [...msgs].reverse().find((m) => m.role === 'assistant' && m.providerId && m.model)
  const s = getSettings()
  const providerId = last?.providerId ?? s.ai.chat.providerId
  const model = last?.model ?? s.ai.chat.model
  if (!providerId || !model) throw new Error(zh ? '还没有设置 AI 模型' : 'No AI model configured')
  const admitted = msgs.filter(
      (message) =>
        message.content.trim() &&
        (message.role === 'user' ||
          (message.status === 'done' &&
            !!messageEvidenceDependencies(message.context, message.id, storage.connection) &&
            attachmentHistoryReadable(message.context, conversationId, storage.connection)))
    ),
    omitted =
      msgs.filter((message) => message.role !== 'user' && message.content.trim()).length -
      admitted.filter((message) => message.role !== 'user').length,
    transcript = admitted
      .map((m) => `${m.role === 'user' ? (zh ? '讲解者' : 'Explainer') : zh ? '学生' : 'Student'}：${clip(m.content, 2000)}`)
      .join('\n')
  // 诊断用对话所用的模型（质量优先），关闭思考
  const operation = storage.operation([conversationId])
  let reader: RequestReadSession | null = null
  try {
    const opened = currentRepresentationVault()
    reader = createRequestReadSession(
      opened,
      {
        requestedHardScope: null,
        conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: [],
        currentSupplements: meta.noteId ? [{ vaultId: opened.vaultId, entityType: 'note', entityId: meta.noteId }] : []
      },
      { signal: operation.signal }
    )
    const reference = await ensureReference(conversationId, meta, reader)
    const guard = () => {
      operation.guard()
      reader!.assertCurrent()
      if (
        storage.requireConversation(conversationId).meta !== conv.meta ||
        transcriptState(storage.listMessages(conversationId)) !== capturedTranscript
      )
        throw new Error('FEYNMAN_INPUT_UNAVAILABLE')
      for (const message of admitted) {
        const current = storage.message(message.id)
        if (
          !current ||
          current.conversationId !== conversationId ||
          current.role !== message.role ||
          current.status !== message.status ||
          current.content !== message.content ||
          current.context !== message.context ||
          current.steps !== message.steps ||
          (message.role !== 'user' && !attachmentHistoryReadable(message.context, conversationId, storage.connection))
        )
          throw new Error('FEYNMAN_INPUT_UNAVAILABLE')
      }
    }
    guard()
    const out = await structured({
      signal: operation.signal,
      guard,
      purpose: 'feynman',
      providerId,
      model,
      system: zh
        ? `你是一位严谨又温和的老师。下面是用户用费曼技巧讲解「${meta.concept}」的记录（一位学生在追问）。请对照参考资料与你的知识，诊断用户自己的讲解：
- 只评价用户（讲解者）说的话，不要把学生的复述算作用户讲清楚了。
- clear：用户确实用自己的话讲清楚的要点。gaps：重要但没讲到、或讲得含糊的要点，hint 说明怎样补。misconceptions：说错的地方并给出正确说法。
- cues：针对 gaps 和 misconceptions 出 2～4 个复习问题，问题短、答案准确（可依据参考资料），用于康奈尔笔记线索栏。
- 用简体中文。`
        : `You are a rigorous but kind teacher. Below is the user explaining "${meta.concept}" using the Feynman technique, with a student asking questions. Diagnose the user's own explanation against the reference and your knowledge:
- Judge only what the explainer said.
- clear: points truly explained; gaps: important points missing or vague, with a hint; misconceptions: errors with corrections.
- cues: 2–4 review questions targeting gaps and errors, short questions and accurate answers.`,
      prompt: [
        reference.reference ? `${zh ? '参考资料' : 'Reference'}：\n${reference.reference}` : '',
        `${zh ? '讲解记录' : 'Transcript'}：\n${transcript}`,
        omitted
          ? zh
            ? '部分旧回答因来源授权失效或依赖记录缺失已省略；不要猜测或复述缺失内容。'
            : 'Some old replies were omitted because source access ended or dependency records are unavailable; do not infer or repeat missing contents.'
          : ''
      ]
        .filter(Boolean)
        .join('\n\n'),
      schema: ReportSchema
    })
    guard()
    const report: FeynmanReport = { ...out, finishedAt: Date.now() }
    const reportId = newId(),
      reportDependencies = captureEvidenceDependencies(
        reader,
        reportId,
        [],
        [
          reference.referenceDependencies ?? null,
          ...admitted
            .filter((message) => message.role !== 'user')
            .map((message) => messageEvidenceDependencies(message.context, message.id, storage.connection))
        ]
      )
    saveMeta(
      conversationId,
      { ...meta, report, reportId, reportVaultId: opened.vaultId, reportHash: payloadHash(JSON.stringify(report)), reportDependencies },
      storage
    )
    // 学习者模型：讲得清楚 → 理解；关键处讲不清 → 没弄懂（从复习卡片进入时“概念”是一个问题，不记）
    if (!conv.incognito && getMemorySettings().autoLearn && report.level !== 'learning' && isConceptLike(meta.concept))
      recordConcept(meta.concept, report.level === 'solid' ? 'understood' : 'confused', {
        conversationId,
        note: report.gaps[0]?.point,
        vaultId: opened.vaultId,
        evidenceDependencies: reportDependencies
      })
    emit('memory:changed', {})
    return report
  } finally {
    reader?.release()
    operation.release()
  }
}

/**
 * 把选中的复习问题补进笔记（康奈尔的线索 + 笔记，之后自动成为复习卡片）。
 * 用户主动的操作：以“自动应用”的提案写入（保留 AI 来源标记，可撤销）。
 */
export function addFeynmanCues(conversationId: string, indices: number[]): { noteId: string; created: boolean } {
  const conv = chatStorage().conversation(conversationId)
  const meta = parseMeta(conv?.meta ?? null)
  const cues = meta?.report?.cues.filter((_, i) => indices.includes(i)) ?? []
  if (!meta || !cues.length) throw new Error('Nothing to add')
  const dependencies = feynmanReportEvidence(meta, conversationId)
  if (meta.reportDependencies && !dependencies) throw new Error('FEYNMAN_INPUT_UNAVAILABLE')
  const zh = zhUI()
  return getSqlite()
    .transaction(() => {
      let noteId = meta.noteId
      let created = false
      if (!noteId || !getNote(noteId)) {
        noteId = createNote({ title: zh ? `费曼练习：${meta.concept}` : `Feynman: ${meta.concept}` }).id
        created = true
      }
      const proposal = createProposal({
        noteId,
        title: zh ? `费曼练习：补上「${meta.concept}」的漏洞` : `Feynman: fill gaps in "${meta.concept}"`,
        ops: cues.map((c) => ({
          op: 'insert_row' as const,
          afterRowId: null,
          cue: markdownToNodes(c.question),
          body: markdownToNodes(c.answer)
        })),
        skill: 'feynman',
        auto: true
      })
      protectProposalAttachments(proposal.id, conversationAttachmentIds(conversationId))
      protectProposalEvidence(proposal.id, mergeEvidenceDependencies(newId(), [dependencies]))
      return { noteId, created }
    })
    .immediate()
}

/* ——— 首页（v0.7.6）：从导航进入时显示历史练习与推荐的概念 ——— */

export function feynmanHome(): FeynmanHome {
  const db = getDb()
  const sessions = chatStorage()
    .allConversations({ kinds: ['feynman'], order: 'updated', limit: 30 })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 30)
    .flatMap((c) => {
      const m = parseMeta(c.meta)
      return m ? [{ id: c.id, concept: m.concept, noteId: m.noteId, level: m.report?.level ?? null, updatedAt: c.updatedAt }] : []
    })
  const practiced = new Set(sessions.map((s) => normConcept(s.concept)))
  const suggestions: FeynmanHome['suggestions'] = []
  const push = (s: FeynmanHome['suggestions'][number]): void => {
    const key = normConcept(s.concept)
    if (!s.concept.trim() || practiced.has(key) || suggestions.some((x) => normConcept(x.concept) === key)) return
    suggestions.push({ ...s, concept: clip(s.concept.replace(/\s+/g, ' ').trim(), 40) })
  }
  // 常忘的卡片：遗忘次数多、正在重学
  for (const c of listCards('weak')
    .filter((c) => c.kind === 'cornell')
    .slice(0, 8)) {
    if (suggestions.length >= 4) break
    push({ concept: c.question, noteId: c.noteId, cardId: c.id, reason: 'weak' })
  }
  // 最近学的笔记
  for (const n of db
    .select({ id: notes.id, title: notes.title })
    .from(notes)
    .where(and(isNull(notes.deletedAt), eq(notes.aiExcluded, false), sql`${notes.title} <> ''`))
    .orderBy(desc(notes.updatedAt))
    .limit(6)
    .all()) {
    if (suggestions.length >= 7) break
    push({ concept: n.title, noteId: n.id, cardId: null, reason: 'recent' })
  }
  return { sessions, suggestions }
}
