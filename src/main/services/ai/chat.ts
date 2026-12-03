import { setImmediate as yieldToMainLoop } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { captureEvaluationChatControl } from './evaluationChatControl'
import {
  assertEvaluationCellLease,
  bindEvaluationChatMessage,
  bindEvaluationCompletionError,
  consumeEvaluationGenerationSend,
  evaluationChatFailureCode,
  EVALUATION_ANSWER_PROTOCOL_ERROR,
  isFinalEvaluationGenerationCall,
  rejectEvaluationAnswerProtocol,
  evaluationChatTimedOut,
  type EvaluationCellLease
} from '../knowledgeHealth/evaluationExecution'
import type { EvidenceDependencyGraph, EvaluationModelBinding } from '@shared/ragCore'
import type { AnswerModelCheck } from '@shared/answerEvidence'
import { isReservedUiOwner } from '../uiStateNamespace'
import { assertDigestHandoff, type DigestHandoff } from '../digestHandoff'
import { chatStorage, type MessageRow as MsgRow, type ConversationRow as ConvRow } from './chatStorage'
import { resolveChatScopeIntent, storeChatScopeIntent, intentHardScope, type ResolvedChatScope } from './chatScopeIntent'
import { assertReadSessionStreamCurrent, commitEvaluationChatEvidence, createRequestReadSession } from './requestReadSession'
import { currentRepresentationVault } from './requestReader'
import { conversationProject, memoryProjectId } from './memoryScope'
import type { ChatSearchHit } from '@shared/chatProjects'
import { readinessForSources, readinessDescription, storedReadiness, createSourceIntegrityTracker } from '../readiness'
import { prepareAttachmentTurn, markAttachmentTurnSent, assertAttachmentTurn, type AttachmentTurn } from './chatAttachments'
import { bindAttachments, bindAttachmentNotes, attachmentStatus, conversationAttachments, noteReference } from '../attachments'
import {
  attachmentHistoryReadable,
  canReadSource,
  conversationProjectSources,
  hasPrivateAttachmentHistory,
  hasAttachmentHistory,
  memoryBlocked
} from '../attachmentsAccess'
import { prepareProjectTurn, type ProjectTurn } from './projectContext'
import { listSegments, resolveSegmentId } from '../segments'
import { bindProjectReaderSource } from '../projectReader'
import { conversationAttachmentIds } from '../attachmentDerived'
import { tr } from '../../lib/messages'
import { detachConversationAttachments } from '../attachments'
import { collectGarbage } from '../assets'
import {
  asSchema,
  hasToolCall,
  stepCountIs,
  streamText,
  ToolChoiceViolationError,
  wrapLanguageModel,
  type LanguageModelMiddleware,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet
} from 'ai'
import { ASK_USER, buildScopeTools } from './scopeTools'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import log from 'electron-log/main'
import { z } from 'zod'
import { getDb, getSqlite, onDatabaseClosing } from '../../db'
import { chatProjects, sources, conversationAttachments as attachmentRefs, uiStates, webPageRefs, webPages } from '../../db/schema'
import { newId } from '../../lib/ids'
import { deviceId } from '../device'
import { emit, onMainEvent } from '../../events'
import { getSettings } from '../settings'
import { type Effort, type ModelTier, type Usage, type ProviderKind } from '@shared/ai'
import { ChatSendSchema, type ChatScope, type ChatSend, type ChatSendRequest } from '@shared/schemas'
import type { Anchor } from '@shared/context'
import type { AgentStep, ChatMessage, Citation, Conversation, SearchHit } from '@shared/types'
import type { WebMode } from '@shared/retrieval'
import { prepareModel } from './model'
import { recognizeRegion, recognizingSources } from '../recognize'
import { capsFor, getProviderRow, learnContextLimit } from './providers'
import { retrieve, retrievalFeedback, type RetrievalResult } from './retrieve'
import { estimateTokens, shortAttachmentBudget, sourceTextBudget, FULL_SOURCE_MAX_TOKENS } from '../../lib/sourceContext'
import { queryPlanFeedback } from './queryPlan'
import { rewriteKnowledgeQuery } from './queryRewrite'
import { reviewAnswerSupport } from './answerSupport'
import { queryRelation } from './followUp'
import { contextLimitFromError, withContextWindowRetry, ModelBudgetError } from './modelContext'
import { contextProfile, createContextPlanner, replaceBudgetedUserText, type ContextPlanInput, type ContextPlanRecord } from './contextPlan'
import type { PreparedModelEvidence } from './evidenceCapture'
import { beginChatTrace, type ChatTraceOwner } from '../knowledgeHealth/traces'
import { legacyCitations, inspectReadingEvidence } from '../knowledgeHealth/evidence'
import { currentCitationRetention } from '../knowledgeHealth/evidenceStore'
import { payloadHash } from '../../db/derivedPayloads'
import {
  assessEvidenceCoverage,
  assessAnswerSupport,
  supplementEvidence,
  evidenceCoverageFeedback,
  type EvidenceStopReason,
  coverageEvidenceKey
} from './evidenceCoverage'
import { contextSourceEvidence, fullSourceEvidence, resolveContext, type FullSourceEvidence } from './context'
import { sourceDeliveryForModel } from './structuredRead'
import { TRANSCRIPT_EVIDENCE_VIEW } from './evidenceReader'
import {
  sameSelectedEvidence,
  contextRootInDomain,
  selectedContextCost,
  matchingTableCitations,
  verifiedNamedRecordRows,
  captureRecordOriginal
} from './selectedContext'
import {
  recoverRecordAnswer,
  malformedRecordSelection,
  recordAnswerCatalog,
  recordSelectionStream,
  verifyRecordSelection,
  type RecordAnswerRow
} from './recordAnswer'
import { expandSelectedContext } from './adjacentContext'
import { selectTableColumnContext } from './tableContext'
import {
  buildTools,
  numberHits,
  registerEvidenceHits,
  renderNumberedHits,
  citationLedgerOf,
  sessionEvidenceDependencies,
  includeMemoryEvidence,
  includeConceptEvidence,
  includeActionEvidence,
  includeMistakeEvidence,
  completeSessionActionEvidence,
  assertSessionContextCurrent,
  stepLabel,
  type AgentSession
} from './tools'
import {
  messageEvidenceDependencies,
  mergeEvidenceDependencies,
  messageContextNeedsEvidence,
  captureScopedRootMetadataInput,
  captureRootMetadataDependencies,
  historyEvidenceDependenciesReadable
} from './evidenceDependencies'
import { McpInputChangedError } from '../mcp/inputOwner'
import { attachNoteToolImages } from './noteToolImages'
import { loadSkill, skillCatalog } from './skills'
import { userCard, getMemory, type MemoryScope } from '../memory'
import { memoryEvidenceGraph } from '../memoryEvidence'
import type { Memory } from '@shared/types'
import { learnerNote } from '../learner'
import { requireRecordingCloudAccess, filterCloudHits } from './recordingPrivacy'
import { activeGoalsText } from '../progress'
import { noteExplainRequest, scheduleExtract } from '../memoryLearn'
import { ensureReference, feynmanPrompt, parseMeta, toInfo as feynmanInfo, type FeynmanMeta } from '../feynman'
import { coachPrompt, coachTurn, ensureCoachMaterial, type CoachMeta } from '../reflectionCoach'
import { getReflection } from '../reflection'
import { app, Notification } from 'electron'
import { promptCatalog, uiModeFor, selectedAnswerUiMode, type UiMode } from '@shared/ui/promptCatalog'
import { UI_DEFAULTS } from '@shared/ui/settings'
import { appendUiEvent, UiEventSchema } from '@shared/ui/events'
import { scanUiFences } from '@shared/ui/fences'
import { parseUiJson, parseUiNode, uiToText, UI_TYPES } from '@shared/ui/catalog'
import { withRun } from '../agent/context'
import { guardTools, asExternalData, externalDataRule, type ToolMeta } from '../agent/wrap'
import { perRunLimit } from '../agent/usage'
import { costOf } from '../agent/pricing'
import { BUILTIN_META, buildDoTools, isProposalTool } from './doTools'
import { assistantMcpTools } from '../mcp/client'
import { getMainWindow } from '../../mainWindow'
import { coverage } from '../retrieval/scoring'
import { webGate, type WebGate } from '../retrieval/webGate'
import { webPolicyOf } from '../retrieval/policy'
import { retrievalStatus } from '../retrieval/gateway'
import { currentRun } from '../agent/context'
import { buildWebTools } from './webTools'
import { previousWebHits, runPreSearchForTurn, runPreReadForTurn } from './chatWeb'
import { directReadIntent } from '../retrieval/readIntent'
import { urlKey } from '../retrieval/backends/normalize'
import { inputForChat } from '../browser/capture'
import type { PageEvidenceInput } from '../browser/pageEvidence'
import type { ActionEvidenceInput } from '../actionEvidence'
import { captureTodayPage } from '../today'
import { captureReviewPage } from '../review'

type ChatInputEvidence = PageEvidenceInput & { actions?: readonly ActionEvidenceInput[]; assertStreamCurrent?(): void }

// AI 对话：检索知识库 → 组织带时间与状态的上下文 → 流式生成 → 记录引用与用量。

const HISTORY_TURNS = 10
/** 一次回答最多的工具调用轮数 */
const MAX_STEPS = 10
const cleanContent = (value: string): string => value.replace(/<external-data\b[^>]*>[\s\S]*?<\/external-data>\s*/g, '').trim()

type StreamStep = Parameters<NonNullable<LanguageModelMiddleware['wrapStream']>>[0]
type ProviderPrompt = StreamStep['params']['prompt']
type ProviderStream = Awaited<ReturnType<StreamStep['doStream']>>['stream']
type ProviderStreamPart = ProviderStream extends ReadableStream<infer Part> ? Part : never
type AnswerPromptMessage = ModelMessage | ProviderPrompt[number]

/** Keep the successful read payloads and their citation witnesses, without
 * asking the provider to continue the earlier tool exchange. Use the same
 * projection for budgeting and for the SDK's normalized transport prompt. */
function evaluationAnswerHistory(messages: ProviderPrompt): ProviderPrompt
function evaluationAnswerHistory(messages: readonly ModelMessage[]): ModelMessage[]
function evaluationAnswerHistory(messages: readonly AnswerPromptMessage[]): AnswerPromptMessage[] {
  return messages.flatMap((message): AnswerPromptMessage[] => {
    if (message.role === 'assistant' && Array.isArray(message.content) && message.content.some((part) => part.type === 'tool-call'))
      return []
    if (message.role !== 'tool') return [message]
    const content = message.content.flatMap((part) => {
      if (part.type !== 'tool-result') return []
      const text = part.output.type === 'text' ? part.output.value : JSON.stringify(part.output)
      return [{ type: 'text' as const, text: asExternalData(part.toolName, text, { maxChars: text.length, overflow: 'reject' }) }]
    })
    return content.length ? [{ role: 'user', content }] : []
  })
}

function tableEvidenceAnswerRule(zh: boolean): string {
  return zh
    ? '表格证据的 unitContext 是解析后的单位。origin 为 table_column 表示来自列标题或列定义，human_correction 表示来自人工校正。rawCellUnit 为 null 表示原单元格未单独声明单位。旧证据中的 declaredUnit 可能来自已核验的列标题。说明单位来源时，引用实际列标题或明确的原件说明。题目只询问单元格保存的值时，只给该值及其引用。回答公式或单位时，分别核对对应原件字段。'
    : 'In table evidence, unitContext gives the interpreted unit. The table_column origin denotes a column header or definition. The human_correction origin denotes a user correction. A null rawCellUnit means the original cell had no separate unit declaration. In older evidence, declaredUnit can come from a verified column header. Cite the actual column header or explicit original statement when reporting where a unit is specified. If the question asks only for a stored cell value, give the value and its citation. Check the corresponding original fields when asked about formulas or units.'
}

function storedCellAnswerInstruction(zh: boolean, kind: FullSourceEvidence['focusedCell']): string {
  if (kind === 'stored_value') {
    return zh
      ? '这道题的范围是一个单元格。答复只写证据中的 cachedValue 和该单元格的引用编号。'
      : 'Answer with the cited cell’s cachedValue and its citation only.'
  }
  if (kind === 'formula_and_cache') {
    return zh
      ? '直接抄录证据中的 formula 和 cachedValue 并引用该单元格。缓存值已保存在原件中，无需进行复算或解释计算过程。'
      : 'Transcribe the cited cell’s formula and cachedValue. The value is saved in the file. Cite the cell and omit calculations.'
  }
  return ''
}

function sourceAttributionRule(zh: boolean): string {
  return zh
    ? '按指定资料回答时，保留每条原文的执行主体、动作、权限和条件。机构、部门、岗位等正式名称按直接支持该事实的原文写，正文、表格和总结里的同一对象都沿用该名称。比较称谓时，先核对是否为同一对象的同一字段；原文确有称谓差异时，注明各自出处。按标题和正文核对各自归属。同一原件的 unitSourceChars 给出片段所属单元的字符范围，引用编号按取回顺序分配。仅在原文支持时说明章节先后、委派或后续审批流程。逐项核对同一行的字段、数值、修饰语及其所属条目。按用户所问的每个要点，选用直接依据中的名称、动词和限定词，附引用。recordHeadings 列出本段所见的重复字段标题及其行号，各标题下的事项按各自标题归属。相邻列举不构成必经步骤；题目涉及两个条目时，分别说明其依据。已答全即结束；另有明确请求时再提供补充分析或建议。语音转写有歧义时，沿用问题指明的对象称谓，标明与转写不一致之处；若确有不同对象，应分别说明。'
    : 'For source-specific questions, preserve who performs each action, their authority and the conditions stated. Use the exact names of organizations, teams and roles from the evidence supporting the claim. Keep those names consistent across prose, tables and summaries. When comparing names, verify that the fields and the entity match. Attribute distinct names to their sources where they genuinely differ. Match each body to its heading. Within one source, unitSourceChars locates the containing unit in original character coordinates. Citation numbers follow retrieval order. Describe section order, delegation or further approval only when established by the source. Check each field, value and qualifier against the entry on its own line. For each requested point use the names, verbs and qualifiers from the directly supporting passage and cite it. recordHeadings lists repeated field headers and their line numbers within this passage. Attribute each item to its heading. Mere adjacency does not establish a prerequisite. If the question spans two entries, attribute each independently. Finish when the requested points are covered. Include additional analysis or advice when requested. When a transcript is ambiguous, keep the identifier specified in the question and explain the discrepancy. Distinguish entities if the evidence identifies different ones.'
}

function readingScopeRule(zh: boolean): string {
  return zh
    ? '仅凭取材模式无法确定哪些段落已读。先核对本轮提供的片段及补读结果。若所问事实仍缺依据且有获准的读取工具，先补读。只说明影响作答的具体缺口。只有读取记录能证实某个范围未读时，才称该范围未读。'
    : 'A delivery mode alone cannot establish which passages were read. Check the supplied excerpts and read results. If a requested fact still lacks evidence, use any available authorized read tools first. Report specific gaps that affect the answer. Describe a range as unread only when the read record establishes that.'
}

function evaluationAnswerSystem(zh: boolean, focusedCell: FullSourceEvidence['focusedCell']): string {
  const instructions = zh
    ? '你是积微的学习助手。请根据本轮已提供的证据直接回答冻结题目。只回答所问事实和必要条件，将直接支持论断的已有编号标在对应句末。现在没有读取工具，请输出面向用户的简洁正文，无需再次补读或执行任何操作。除非题目要求其他语言，请用简体中文。'
    : "You are Jiwei's learning assistant. Answer the frozen question from the evidence already supplied. Give the requested facts and necessary conditions, citing existing evidence numbers next to the claims they directly support. No read tools are available now. Provide a concise final answer without further actions. Use English unless the question requests another language."
  return [
    instructions,
    readingScopeRule(zh),
    sourceAttributionRule(zh),
    tableEvidenceAnswerRule(zh),
    storedCellAnswerInstruction(zh, focusedCell),
    externalDataRule(zh)
  ]
    .filter(Boolean)
    .join('\n')
}

/** A tools-free DeepSeek request can still return its internal call syntax.
 * Hold just a possible marker prefix before sending answer or reasoning text to the SDK. */
function guardDeepSeekAnswer(stream: ProviderStream, lease: EvaluationCellLease) {
  const marker = '<｜｜DSML｜｜'
  let pending: Extract<ProviderStreamPart, { type: 'text-delta' | 'reasoning-delta' }> | undefined
  return stream.pipeThrough(
    new TransformStream<ProviderStreamPart, ProviderStreamPart>({
      transform(part, output) {
        if (part.type === 'tool-call' || part.type === 'tool-input-start') rejectEvaluationAnswerProtocol(lease)
        if (pending && (!('id' in part) || part.id !== pending.id || part.type !== pending.type)) {
          if (pending.delta.startsWith('<｜｜')) rejectEvaluationAnswerProtocol(lease)
          output.enqueue(pending)
          pending = undefined
        }
        if (part.type !== 'text-delta' && part.type !== 'reasoning-delta') {
          output.enqueue(part)
          return
        }
        const text = (pending?.delta ?? '') + part.delta
        if (text.includes(marker)) rejectEvaluationAnswerProtocol(lease)
        let suffix = Math.min(text.length, marker.length - 1)
        while (suffix && !text.endsWith(marker.slice(0, suffix))) suffix--
        const end = text.length - suffix
        if (end > 0) output.enqueue({ ...part, delta: text.slice(0, end) })
        pending = suffix ? { ...part, delta: text.slice(end) } : undefined
      },
      flush(output) {
        if (!pending) return
        if (pending.delta.startsWith('<｜｜')) rejectEvaluationAnswerProtocol(lease)
        output.enqueue(pending)
      }
    })
  )
}
const running = new Map<string, { controller: AbortController; beforeAbort?: () => void }>()
/**
 * 用户卡片按对话保持稳定；每次使用仍核验原记忆及其来源授权。
 * 后台新增记忆留到下次对话；撤权、删除或原记忆变化立即重建。
 */
const cards = new Map<string, { text: string | null; inputs: Memory[]; projectId: string | null }>()
const cardLifetimes = new WeakSet<ReturnType<typeof getSqlite>>()
export function cardFor(conversationId: string, zh: boolean, onEvidence?: MemoryScope['onEvidence']): string | null {
  const connection = getSqlite()
  if (!cardLifetimes.has(connection)) {
    cardLifetimes.add(connection)
    const stopClosing = onDatabaseClosing((closing) => {
      if (closing !== connection) return
      cards.clear()
      stopClosing()
    })
  }
  const cached = cards.get(conversationId)
  if (
    cached &&
    (cached.projectId !== memoryProjectId(conversationId) ||
      cached.inputs.some((memory) => {
        const current = getMemory(memory.id)
        return (
          !current ||
          current.status !== 'active' ||
          current.content !== memory.content ||
          current.projectId !== memory.projectId ||
          JSON.stringify(current.evidence) !== JSON.stringify(memory.evidence) ||
          !memoryEvidenceGraph(current, conversationId)
        )
      }))
  )
    cards.delete(conversationId)
  if (!cards.has(conversationId)) {
    if (cards.size > 200) cards.delete(cards.keys().next().value!)
    const inputs: Memory[] = [],
      text = userCard(zh, {
        projectId: memoryProjectId(conversationId),
        conversationId,
        onEvidence: (_graph, memory) => inputs.push(memory)
      })
    cards.set(conversationId, { text, inputs, projectId: memoryProjectId(conversationId) })
  }
  const entry = cards.get(conversationId)!
  for (const memory of entry.inputs) {
    const graph = memoryEvidenceGraph(memory, conversationId)
    if (!graph) throw new Error('MEMORY_INPUT_UNAVAILABLE')
    onEvidence?.(graph, memory)
  }
  return entry.text
}

export function invalidateUserCards(conversationIds?: string[]): void {
  if (conversationIds) for (const id of conversationIds) cards.delete(id)
  else cards.clear()
}
onMainEvent('memory:profileChanged', () => invalidateUserCards())
onMainEvent('chatProjects:changed', () => invalidateUserCards())

const resolvedAnchor = (raw: string | null): Anchor | null => {
  if (!raw) return null
  const anchor = JSON.parse(raw) as Anchor
  return anchor.parentType === 'source' && anchor.ownerId
    ? { ...anchor, ownerId: resolveSegmentId(anchor.ownerId) ?? anchor.ownerId }
    : anchor
}
const toConversation = (r: ConvRow): Conversation => ({
  id: r.id,
  title: r.title,
  projectId: r.projectId,
  lastMessageAt: r.createdAt,
  scope: JSON.parse(r.scope) as ChatScope,
  web: r.web as WebMode | null,
  pinned: r.pinned,
  incognito: r.incognito,
  kind: r.kind,
  anchor: resolvedAnchor(r.anchor),
  feynman: r.kind === 'feynman' ? feynmanInfo(parseMeta(r.meta)) : null,
  reflectionId: r.kind === 'reflection' && r.meta ? ((JSON.parse(r.meta) as { reflectionId?: string }).reflectionId ?? null) : null,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt
})

const HistoryOmissionsSchema = z.strictObject({
  omittedMessages: z
    .number()
    .int()
    .min(1)
    .max(HISTORY_TURNS * 2 + 2),
  reasonCode: z.literal('EVIDENCE_HISTORY_UNAVAILABLE')
})
/** Project only the known generation-time count and reason, never arbitrary
 * stored metadata, source identities or bodies into the message DTO. */
function storedHistoryOmissions(row: MsgRow): ChatMessage['historyOmissions'] {
  if (row.role !== 'assistant') return null
  try {
    const metadata = JSON.parse(row.context ?? '{}'),
      parsed = HistoryOmissionsSchema.safeParse(metadata?.historyDependencyOmissions)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const toMessage = (r: MsgRow): ChatMessage => ({
  id: r.id,
  attachments:
    r.role === 'user'
      ? attachmentStatus([
          ...getDb()
            .select({ id: attachmentRefs.sourceId })
            .from(attachmentRefs)
            .where(eq(attachmentRefs.messageId, r.id))
            .all()
            .map((a) => a.id),
          ...messageEvidenceRootIds(r.context, 'attachmentNotes').map((id) => `note:${id}`)
        ])
      : [],
  conversationId: r.conversationId,
  role: r.role,
  readiness: r.role === 'assistant' ? storedReadiness(r.context, r.conversationId) : [],
  content: r.content,
  uiText: r.uiText,
  reasoning: r.reasoning,
  citations: r.citations ? currentCitationRetention(getSqlite(), r.id, legacyCitations(JSON.parse(r.citations) as Citation[])) : [],
  providerId: r.providerId,
  model: r.model,
  effort: r.effort as Effort | null,
  usage: r.usage ? (JSON.parse(r.usage) as ChatMessage['usage']) : null,
  status: r.status,
  error: r.error,
  skill: r.skill,
  steps: r.steps ? (JSON.parse(r.steps) as AgentStep[]) : [],
  // 用户消息附带了当前页面（「今日」、复习卡片、错题……）或本轮带着附件：回答依据的是用户自己的数据，不是“通用知识”
  contextual: r.role === 'user' && !!r.context && (/"page":\{"title"/.test(r.context) || /"attachmentSourceIds":\["/.test(r.context)),
  historyOmissions: storedHistoryOmissions(r),
  createdAt: r.createdAt
})

/** 对话页列表：就地提问（inline）挂在原文旁边，费曼练习（feynman）在复习与学习经历中，都不在其中 */
export function listConversations(): Conversation[] {
  return chatStorage()
    .allConversations({ kinds: ['chat', 'workspace'] })
    .map((c) => ({ ...toConversation(c), lastMessageAt: c.lastMessageAt }))
}

export function searchConversations(query: string): ChatSearchHit[] {
  return chatStorage().search(query)
}

export function getConversation(id: string): Conversation | null {
  const row = chatStorage().conversation(id)
  return row ? toConversation(row) : null
}

export function listThreads(parentId: string): Conversation[] {
  return chatStorage()
    .allConversations({ kinds: ['inline'], parentId })
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(toConversation)
}

export function listMessages(conversationId: string): ChatMessage[] {
  return chatStorage().listMessages(conversationId).map(toMessage)
}

export function updateConversation(
  id: string,
  patch: { title?: string; scope?: ChatScope; pinned?: boolean; web?: WebMode | null; projectId?: string | null }
): void {
  if (
    patch.projectId &&
    !getDb()
      .select({ id: chatProjects.id })
      .from(chatProjects)
      .where(and(eq(chatProjects.id, patch.projectId), isNull(chatProjects.deletedAt)))
      .get()
  )
    throw new Error('Project not found')
  getDb().transaction(() => {
    chatStorage().updateConversation(id, {
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.scope ? { scope: JSON.stringify(patch.scope) } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.web !== undefined ? { web: patch.web } : {}),
      updatedAt: Date.now(),
      updatedBy: deviceId()
    })
    if (patch.scope)
      storeChatScopeIntent(
        getSqlite(),
        id,
        resolveChatScopeIntent(getSqlite(), { conversationId: id, projectId: null, requestedScope: patch.scope })
      )
  })
  if (patch.projectId !== undefined) {
    const family = conversationFamily(id)
    for (const childId of family)
      chatStorage().updateConversation(childId, { projectId: patch.projectId, updatedAt: Date.now(), updatedBy: deviceId() })
    invalidateUserCards([...family])
    emit('chatProjects:changed', {})
  }
}

function conversationFamily(id: string): Set<string> {
  const storage = chatStorage(),
    family = new Set([id])
  for (const conversationId of family) {
    const ids = new Set(storage.messageIds(conversationId))
    for (const c of storage.allConversations({ kinds: ['inline'] }))
      if (c.kind === 'inline' && c.anchorParentId && ids.has(c.anchorParentId)) family.add(c.id)
  }
  return family
}

export async function deleteConversation(id: string): Promise<void> {
  const db = getDb(),
    family = conversationFamily(id)
  const storage = chatStorage(),
    ids = new Map([...family].map((id) => [id, storage.messageIds(id)]))
  for (const conversationId of family) storage.invalidate(conversationId)
  db.transaction((tx) => {
    for (const conversationId of family) {
      detachConversationAttachments(conversationId)
      tx.delete(webPageRefs).where(eq(webPageRefs.conversationId, conversationId)).run()
      const messageIds = ids.get(conversationId)!.filter((id) => !isReservedUiOwner(id))
      if (messageIds.length) tx.delete(uiStates).where(inArray(uiStates.messageId, messageIds)).run()
      storage.deleteConversation(conversationId)
      cards.delete(conversationId)
    }
  })
  // Notify after the authority transaction, including attachment-free and memory-only owners.
  emit('chat:conversations-ended')
  await collectGarbage()
}

const fmtDate = (ts: number | null): string => (ts ? new Date(ts).toISOString().slice(0, 10) : '未知')

/**
 * 固定规则、获准技能目录、项目指令和日期保留在系统提示。
 * 卡片与目标事实由当前用户消息的数据边界提供。
 */
function systemPrompt(
  zh: boolean,
  tier: ModelTier,
  incognito: boolean,
  conversationId: string,
  uiMode: UiMode,
  localUi: boolean,
  evaluation?: EvaluationTurn
): string {
  const rules = zh
    ? `你是「积微」的学习助手，帮助用户理解、整理和内化自己学到的知识。用户的知识库 = 用户写的笔记 + 用户上传的原始资料。
规则：
1. 优先依据「知识库片段」回答。用到某个片段时，在句末标注编号，如 [1] 或 [2][3]。只能使用已出现的编号（包括工具返回的编号）。对于明确限定对象、属性或条件的事实问题，只答所问事实和理解它们所需的条件。每项事实紧接直接支持它的片段编号。 ${sourceAttributionRule(true)}
2. 片段带有时间与状态。知识库片段代表用户自己学过、记过的内容，网页资料代表公开世界的说法。两边冲突时按问题类型处理：问“我学过什么 / 我的笔记或资料里怎么说 / 课上怎么讲”，以知识库为准，网页只作补充；问事实性、时效性问题（价格、版本、政策、最新研究、新闻），以更新、更权威的来源为准，并明确写出“你的笔记（日期）写的是 X，现在某来源的说法是 Y”；两边都不够权威或无法判断时，并列两种说法，不替用户选。“已过时”只作历史参考；“存疑”需提醒核实。发现用户的笔记可能过时，建议用户把它标为存疑或已过时，不要声称已经改了笔记。用户亲手写的内容最能代表用户自己的理解。
3. 用户限定“按资料”或“根据原文”时，答全所问事实即可。用户还要求一般做法或建议时，另段注明“（以下来自通用知识）”。其他问题可按需补充通用知识，不为通用知识标引文编号。
4. 「上下文」是用户此刻指着的内容（选中的文字、所在段落、视频时间段等）。用户说“这个 / 这里 / 刚才 / 这段”时，指的就是它。
5. 需要时使用工具：片段不够就 knowledge_search；修改笔记只能通过 note_* 工具提交提案（用户确认后才生效），不要声称已经改好了。
6. 任务与某个技能相符时，先 skills_load 再照做。
7. {{MEMORY_RULE}}
8. 使用简洁的 Markdown。始终用简体中文回答（工具结果或资料是其他语言时也一样），除非用户明确用其他语言提问。
9. 用户交代的事（建行动项、建目标、放进收件箱、新建笔记、出练习卷……）直接用工具去办，不要只给建议。写入会先请用户在界面上确认，确认结果以工具返回为准；用户拒绝时尊重决定，不要换个工具重试。
10. ${externalDataRule(true)}
11. 范围：用户要你整理、总结、画导图、做表格或时间线，却没说清是哪部分，而资料较长（「上下文」里只是其中可见的一部分）时，先用 source_outline 看规模与章节，再用 ask_user 让用户选（当前页 / 某一章 / 整份资料 / 指定页码），不要默认只用当前页。范围已明确时用 source_read 按原生范围或 next 分页读取；用户要求后台整理并保存为笔记提案时用 source_digest，按原政策确认费用。
13. 排学习计划必须先用 goals_list 找方向，plan_list 查询该方向的日程并给出方向链接，引导用户点“排计划”预览确认；不要用 plan_event_create 批量冒充排期。
12. ${readingScopeRule(true)} 所选文字单元的数量和读取完成状态只适用于本次返回的范围。原件文字覆盖未核实时，用引用指明已核对的片段。原生字段路径中的数字是结构偏移。只有原文标签或明确的定位信息证实页码、表序号或行号时，才在回答中给出这些编号。
14. 联网：<检索情况> 说明了本轮能否联网、知识库覆盖情况和时效需求。能联网且知识库不足或需要最新信息时，用 web_search（必要时再用 read_url）补充；知识库已经足够且不需要最新信息时不要联网。不能联网时按 <检索情况> 里的提示处理。网页资料同样用 [编号] 引用。片段与问题无关或不足，且本轮可用普通读取工具时，应在已获准范围及剩余工具和上下文预算内实际补读后再回答，不要只表示可以去读。回答现有证据支持的部分并指出其余具体缺口；不得由未读到推断原件、笔记或整个知识库没有相关内容，也不要引用无关片段来说明缺口。不要编造网址，不要把用户的私人信息写进搜索词。调用工具前不需要先说“我来读一下”之类的过渡句；如果要说，也用回答所用的语言。回答里不要提到 <external-data>、<检索情况> 这类标记。`
    : `You are Jiwei's learning assistant. The knowledge base = the user's notes + the source materials they uploaded.
Rules:
1. Prefer the "knowledge base excerpts". Cite used excerpts at sentence end like [1] or [2][3]; only use numbers that appeared (including tool results). For a factual question that specifies items, attributes or conditions, give the requested facts and the conditions needed to interpret them. Place the citations that directly establish each claim next to it. ${sourceAttributionRule(false)}
2. Excerpts carry dates and status. Knowledge-base excerpts are what the user has learned and noted; web material is what the public world says. When they conflict, decide by question type: for "what did I learn / what do my notes or sources say / what did the course say", the knowledge base wins and the web only supplements; for factual or time-sensitive questions (prices, versions, policies, recent research, news), prefer the newer and more authoritative source and say explicitly "your note (date) says X; now <source> says Y"; if neither side is authoritative enough or you cannot tell, present both and do not choose for the user. "Outdated" is historical only; ask to verify "disputed". If a note may be outdated, suggest marking it disputed or outdated; never claim you changed it. User-written content best reflects their own understanding.
3. For questions limited to a specified source, finish after answering the requested facts. If the user also requests general advice, label it in a separate paragraph "(From general knowledge)". Other questions may use general knowledge as needed without source citations for it.
4. "Context" is what the user is pointing at now (selection, paragraph, media time range). "this / here / just now" refers to it.
5. Use tools when needed: knowledge_search for more excerpts; change notes only via note_* proposal tools (applied after the user confirms) — never claim edits are done.
6. When a task matches a skill, call skills_load first and follow it.
7. {{MEMORY_RULE}}
8. Use concise Markdown. Always answer in English (even if tools or sources are in another language) unless the user writes in another language.
9. When the user asks you to get something done (create actions, goals, inbox items, notes, practice sets…), use tools to do it rather than only advising. Writes are confirmed by the user in the UI; trust the tool result. If the user declines, respect it and do not retry with another tool.
10. ${externalDataRule(false)}
11. Scope: when the user asks you to organize, summarize, map, tabulate or timeline material without saying which part, and the source is long (the "context" shows only the visible part), first call source_outline, then ask_user to choose (this page / a chapter / the whole source / a page range). Do not silently use only the current page. For a specified scope, continue with source_read native ranges or next. Use source_digest for a requested background note proposal with cost confirmation.
13. For study scheduling, find the direction with goals_list, use plan_list with its goalId to link it, and guide the user to Schedule a plan for preview and confirmation.
12. ${readingScopeRule(false)} Selected text unit counts and read completion apply only to the returned range. If coverage of the original text is unverified, identify the excerpts you used with citations. Numeric indexes in a native field path are structural offsets. In the answer, give a page, table, or row number only when an explicit source label or locator verifies it.
14. Web: <retrieval> says whether the web is available this turn, how well the knowledge base covers the question, and whether current information is needed. If the web is available and the knowledge base is insufficient or current information is needed, use web_search (then read_url when needed); if the knowledge base is enough and nothing current is needed, do not search. If the web is unavailable, follow the note in <retrieval>. Cite web material with [n] as well. If excerpts are unrelated or insufficient and ordinary read tools are available this turn, use them within the authorized scope and remaining tool/context budgets before answering; do not merely offer to read. Answer what the supplied evidence supports and state the remaining gaps; do not infer absence from originals, notes or the whole knowledge base, or cite unrelated excerpts to justify a gap. Never invent URLs and never put the user's private information in queries. No filler sentence is needed before calling a tool; if you say one, use the answer's language. Never mention markers such as <external-data> or <retrieval> in the answer.`
  // 无痕对话没有记忆工具：规则也要一致，否则模型会去调用不存在的工具
  const memoryRule = evaluation
    ? zh
      ? '本次使用冻结题集与资料版本；只使用本轮证据和获准读取工具，不读取或保存个人记忆，不修改知识，不执行办事或联网。'
      : 'This turn uses a frozen evaluation case and source version. Use only supplied evidence and authorized read tools; do not read or save personal memory, change knowledge, perform actions or access the web.'
    : incognito
      ? zh
        ? '这是无痕对话：不要记录任何关于用户的信息；用户要求“记住”时，告诉他无痕对话中不会记住，可以在普通对话中再说一次。'
        : 'This is an incognito chat: do not record anything about the user; if asked to remember, explain that incognito chats are not remembered.'
      : zh
        ? '用户明确要求记住，或表达了稳定的偏好、目标、背景时，用 memory_remember 记下；不要记一次性的请求。'
        : 'Use memory_remember when the user explicitly asks to remember, or states stable preferences, goals or background; not for one-off requests.'
  const project = evaluation ? null : conversationProject(conversationId)
  const projectPrompt = project?.instructions.trim() ? `<project>${project.instructions}</project>` : null
  return [
    rules.replace('{{MEMORY_RULE}}', memoryRule),
    tableEvidenceAnswerRule(zh),
    promptCatalog(uiMode, zh, localUi),
    evaluation ? null : skillCatalog(tier, zh),
    projectPrompt,
    `${zh ? '今天是' : 'Today is'} ${fmtDate(evaluation?.referenceTime ?? Date.now())}。`
  ]
    .filter(Boolean)
    .join('\n\n')
}

function excerptBlock(zh: boolean, kb: string): string {
  const tag = zh ? '知识库片段' : 'excerpts'
  return `<${tag}>\n${kb || (zh ? '（没有检索到相关内容）' : '(none found)')}\n</${tag}>`
}

/** 本轮用户消息：上下文 + 检索片段 + 预加载的技能 + 问题 */
function turnMessage(
  zh: boolean,
  text: string,
  ctx: string,
  excerpts: string,
  skill: string | null,
  web: { gate: WebGate; mode: WebMode; failed: boolean; material: string; previous: string }
): string {
  const parts: string[] = []
  if (ctx)
    parts.push(
      `<${zh ? '上下文' : 'context'}>\n${asExternalData('turn-context', ctx, { maxChars: ctx.length, overflow: 'reject' })}\n</${zh ? '上下文' : 'context'}>`
    )
  if (web.gate.status !== 'not-allowed') {
    const state = {
      available: zh ? `可用（${web.mode === 'always' ? '总是' : '自动'}）` : `available (${web.mode})`,
      'academic-only': zh
        ? '可用：用户给出的网址可以用 read_url 读取；搜索只能查学术论文（web_search 用 type=academic），网页搜索未配置'
        : 'available: URLs the user gave can be read with read_url; search covers academic papers only (web_search with type=academic); web search is not configured',
      'read-only': zh ? '仅阅读指定网址；没有配置搜索服务' : 'read the specified URLs only; Search is unconfigured',
      off: zh ? '已关闭' : 'turned off',
      unconfigured: zh ? '未配置搜索服务' : 'no search service configured',
      context: zh ? '本轮不联网：你在问选中或指定的内容' : 'not used this turn: the question is about the selected or chosen content'
    }[web.gate.status]
    const cov = zh ? { enough: '充足', partial: '部分', none: '没有' }[web.gate.coverage] : web.gate.coverage
    const yesNo = (value: boolean): string => (zh ? (value ? '是' : '否') : value ? 'yes' : 'no')
    const separator = zh ? '：' : ': '
    const report = [
      `${zh ? '联网' : 'Web'}${separator}${web.failed ? (web.gate.preRead ? (zh ? '本轮未获得指定网页正文，不要编造页面内容' : 'The requested page could not be read; do not invent its contents') : zh ? '本轮搜索失败' : 'search failed this turn') : state}`,
      `${zh ? '知识库覆盖' : 'Knowledge base coverage'}${separator}${cov}`,
      `${zh ? '时效需求' : 'Needs current info'}${separator}${yesNo(web.gate.timeSensitive)}`,
      `${zh ? '用户明确要求联网' : 'User asked to search'}${separator}${yesNo(web.gate.explicitAsk)}`,
      // 只在本轮确实不能联网时给出这条指示：写进固定规则里时，能联网的回答也会被带偏去谈“未联网”
      ...(web.failed || web.gate.status === 'off' || web.gate.status === 'unconfigured'
        ? [
            zh
              ? '提示：问题需要最新信息时，在回答开头说明“未联网，以下内容可能不是最新的”，并提示可以在输入框旁打开联网'
              : 'Note: if the question needs current information, start the answer with "Not connected to the web; the following may be out of date" and mention the web toggle next to the input box'
          ]
        : [])
    ].join('\n')
    parts.push(`<${zh ? '检索情况' : 'retrieval'}>\n${report}\n</${zh ? '检索情况' : 'retrieval'}>`)
  }
  if (excerpts) parts.push(excerpts)
  if (web.material) parts.push(`<${zh ? '网页资料' : 'web'}>\n${asExternalData('web_search', web.material)}\n</${zh ? '网页资料' : 'web'}>`)
  if (web.previous)
    parts.push(
      `<${zh ? '上一轮网页引用' : 'previous-web-citations'}>\n${asExternalData('previous-web-citations', web.previous)}\n</${zh ? '上一轮网页引用' : 'previous-web-citations'}>`
    )
  if (skill) parts.push(`<${zh ? '技能' : 'skill'}>\n${skill}\n</${zh ? '技能' : 'skill'}>`)
  parts.push(parts.length ? `${zh ? '用户' : 'User'}：${text}` : text)
  return parts.join('\n\n')
}

function tableCitationBlock(zh: boolean, tableMatches: ReturnType<typeof matchingTableCitations>, hasColumns: boolean): string {
  if (!tableMatches.length) return ''
  const body = JSON.stringify({ coverage: 'matched_rows', rows: tableMatches })
  return [
    zh
      ? '以下是与问题匹配的工作表行。每行只用于回答能核实含义和值的字段，并引用该行的 citation 编号。对于问题里的其他事实，分别引用直接支持它们的证据。字段含义不清时，先在获准资料中核对列标题或原文位置，仍无法确认时说明缺少的依据。row 是工作表行号。整表的唯一性、占比或缺失需要核对题目范围内的全部相关行。合计单元格支持它记录的数值，按实际读到的行和区域说明覆盖范围。'
      : 'The following rows match the question. Use each row only for fields whose meaning and value it verifies. Cite its citation number for those fields. Cite the evidence that supports each other requested fact. If a field is ambiguous, verify its column label or original location within the allowed material. State what evidence is missing if you cannot verify it. row is the worksheet row number. Claims about uniqueness, prevalence, or absence across a sheet require complete evidence for the requested range. A total cell supports its stated value. Describe coverage using the rows and ranges actually read.',
    hasColumns &&
      (zh
        ? 'columns 中的值按原单元格地址对应。回答题目所问的字段，每个值仅用于其所在行和列。只有原文明确写出字段之间的条件、限制或许可关系时，才据此作答。引用依赖字段含义的结论时，同时引用数据行和 labelCitation。suggested 表示列名关系来自版面推断，须核对有编号的原始单元格，存在歧义时说明。'
        : 'The values in columns use their original cell addresses. Answer the requested fields and apply each value within its own record and column. Report conditions, restrictions or permissions across fields only when the source states the relationship. Cite both the data row and labelCitation for conclusions that depend on the meaning of a field. A suggested relationship is inferred from layout. Check the numbered source cells and report any ambiguity.'),
    asExternalData('matching-table-citations', body, { maxChars: body.length, overflow: 'reject' })
  ]
    .filter(Boolean)
    .join('\n')
}

export interface SendResult {
  conversation: Conversation
  userMessage: ChatMessage
  assistantMessageId: string
  effort: Effort | null
}

type EvaluationChatIdentity = Readonly<{
  conversationId: string
  userMessageId: string
  assistantMessageId: string
  contextMessageIds: readonly string[]
}>
type EvaluationTurn = {
  lease: EvaluationCellLease
  modelBinding: EvaluationModelBinding
  identity: EvaluationChatIdentity
  signal: AbortSignal
  referenceTime: number
  assertCurrent(): void
}

function sendInTransaction(
  input: ChatSend,
  readScope: ResolvedChatScope,
  effectiveEffort: Effort | null,
  captured?: ChatInputEvidence,
  evaluationHistory?: {
    previousQuestions: readonly string[]
    contextMessageIds: string[]
    questionDependencies: readonly EvidenceDependencyGraph[]
  }
): SendResult {
  const storage = chatStorage()
  if (evaluationHistory && input.conversationId) throw new Error('EVALUATION_CHAT_FRESH_CONVERSATION_REQUIRED')
  const anchor = input.conversationId ? storage.conversation(input.conversationId)?.anchor : null
  const attachmentIds = input.attachments ?? []
  if (attachmentIds.length && (input.feynman || input.reflectionId || ['feynman', 'reflection'].includes(input.kind ?? '')))
    throw new Error('Attachments are not supported in this conversation')
  const messageAnchor = input.anchor?.parentType === 'message' ? input.anchor : null
  const reply = messageAnchor ? storage.message(messageAnchor.parentId) : null
  const parent = reply ? storage.conversation(reply.conversationId) : null
  if (
    messageAnchor &&
    (!reply ||
      reply.role !== 'assistant' ||
      reply.status === 'streaming' ||
      !parent ||
      parent.deletedAt !== null ||
      parent.id !== messageAnchor.ownerId ||
      !attachmentHistoryReadable(reply.context, parent.id))
  )
    throw new Error(tr('原回复已不可用', 'The original reply is no longer available'))
  const inheritPrivate = !!parent && (hasPrivateAttachmentHistory(parent.id) || hasAttachmentHistory(parent.id))
  const latestMessage = input.conversationId ? storage.listMessages(input.conversationId, { descending: true, limit: 1 })[0] : null
  const now = Math.max(Date.now(), latestMessage ? latestMessage.createdAt + 1 : 0)
  let convId = input.conversationId
  if (!convId) {
    convId = newId()
    storage.insertConversation({
      id: convId,
      projectId: input.projectId ?? null,
      title: input.feynman
        ? input.feynman.concept.slice(0, 40)
        : input.text.replace(/\s+/g, ' ').slice(0, 40) || tr('附件对话', 'Attachment chat'),
      scope: JSON.stringify(input.scope),
      web: input.web ?? null,
      incognito: !!input.incognito || !!parent?.incognito,
      kind: input.feynman ? 'feynman' : input.reflectionId ? 'reflection' : (input.kind ?? 'chat'),
      anchor: input.anchor ? JSON.stringify(input.anchor) : null,
      anchorParentId: input.anchor?.parentId ?? input.feynman?.noteId ?? null,
      meta: input.reflectionId
        ? JSON.stringify({ reflectionId: input.reflectionId } satisfies CoachMeta)
        : input.feynman
          ? JSON.stringify({
              concept: input.feynman.concept.trim(),
              noteId: input.feynman.noteId ?? null,
              cardId: input.feynman.cardId ?? null,
              report: null
            } satisfies FeynmanMeta)
          : inheritPrivate
            ? JSON.stringify({ suppressAttachmentMemory: true })
            : null,
      createdAt: now,
      updatedAt: now,
      updatedBy: deviceId()
    })
  } else {
    storage.updateConversation(convId, {
      scope: JSON.stringify(input.scope),
      ...(input.web !== undefined ? { web: input.web } : {}),
      updatedAt: now
    })
  }
  // Only the Main-owned evaluation entry supplies these frozen user questions.
  // They precede the current real turn and have no fabricated assistant answer.
  for (const [index, text] of evaluationHistory?.previousQuestions.entries() ?? []) {
    const id = newId(),
      createdAt = now - evaluationHistory!.previousQuestions.length + index
    storage.insertMessage({
      id,
      conversationId: convId!,
      role: 'user',
      content: text,
      context: JSON.stringify({ evidenceDependencies: mergeEvidenceDependencies(id, evaluationHistory!.questionDependencies) }),
      status: 'done',
      createdAt,
      updatedAt: createdAt
    })
    evaluationHistory!.contextMessageIds.push(id)
  }
  const userMsg: MsgRow = {
    id: newId(),
    conversationId: convId,
    role: 'user',
    content: input.text,
    uiText: null,
    reasoning: null,
    citations: null,
    context:
      input.context || input.uiEvent ? JSON.stringify({ ...input.context, ...(input.uiEvent ? { uiEvent: input.uiEvent } : {}) }) : null,
    skill: input.skill ?? null,
    steps: null,
    providerId: null,
    model: null,
    effort: null,
    usage: null,
    status: 'done',
    error: null,
    createdAt: now,
    updatedAt: now
  }
  const noteIds = attachmentIds.filter((id) => id.startsWith('note:')).map((id) => id.slice(5))
  if (input.readerSource && input.context?.sourceId !== input.readerSource.sourceId)
    throw new Error(tr('阅读来源与当前上下文不一致', 'Reader source does not match the current context'))
  bindProjectReaderSource(convId, input.readerSource)
  const rawSourceIds = attachmentIds.filter((id) => !id.startsWith('note:'))
  const sourceIds = rawSourceIds.length ? bindAttachments(convId, rawSourceIds, userMsg.id) : []
  if (noteIds.length) bindAttachmentNotes(convId, noteIds)
  input.attachments = [...sourceIds, ...noteIds.map((id) => `note:${id}`)]
  storeChatScopeIntent(getSqlite(), convId, readScope)
  requireRecordingCloudAccess({ ...input, ...(anchor ? { anchor: JSON.parse(anchor) as Anchor } : {}) }, convId)
  const active = conversationAttachments(convId)
    .filter((a) => !a.sourceId.startsWith('note:') && !a.deleted && canReadSource(a.sourceId, convId))
    .map((a) => a.sourceId)
  const c = storage.requireConversation(convId)
  if (attachmentIds.length && ['feynman', 'reflection'].includes(c.kind))
    throw new Error('Attachments are not supported in this conversation')
  if (c.kind === 'inline')
    for (const id of sourceIds) {
      const a = attachmentStatus([id])[0],
        ext = a && a.name.split('.').at(-1)?.toLowerCase()
      if (
        !a ||
        (a.kind !== 'image' &&
          (['pdf', 'epub', 'pptx', 'xlsx', 'csv'].includes(ext ?? '') ||
            a.kind === 'audio' ||
            a.kind === 'video' ||
            a.status !== 'ready' ||
            listSegments(id).reduce((n, g) => n + Array.from(g.text).length, 0) > 12000))
      )
        throw new Error(tr('请在积微助手对话里添加这类附件', 'Add this type of attachment in Jiwei Assistant chat'))
    }
  userMsg.context = JSON.stringify({
    ...(userMsg.context ? JSON.parse(userMsg.context) : {}),
    attachmentSourceIds: active,
    attachmentNotes: noteIds
  })
  // Capture the actual predecessor synchronously in the same insertion
  // transaction. Later queued/concurrent sends cannot replace this relation.
  const previousUser = storage.listMessages(convId, { role: 'user', descending: true, limit: 1 })[0]
  captured?.assertCurrent()
  userMsg.context = JSON.stringify({
    ...JSON.parse(userMsg.context ?? '{}'),
    previousUserMessageId: previousUser?.id ?? null,
    ...(captured || evaluationHistory
      ? {
          evidenceDependencies: mergeEvidenceDependencies(userMsg.id, [
            ...(captured ? [captured.graph] : []),
            ...(evaluationHistory?.questionDependencies ?? [])
          ])
        }
      : {})
  })
  storage.insertMessage(userMsg)
  const assistantId = newId()
  storage.insertMessage({
    id: assistantId,
    conversationId: convId,
    role: 'assistant',
    content: '',
    providerId: input.providerId,
    model: input.model,
    effort: effectiveEffort,
    status: 'streaming',
    createdAt: now + 1,
    updatedAt: now + 1
  })
  storage.updateMessage(assistantId, {
    context: JSON.stringify({
      attachmentSourceIds: active,
      attachmentNotes: noteIds,
      projectPrivateSourceIds: conversationProjectSources(convId)
        .filter((s) => s.private)
        .map((s) => s.itemId),
      userMessageId: userMsg.id,
      previousUserMessageId: previousUser?.id ?? null
    })
  })
  return {
    conversation: toConversation(storage.requireConversation(convId)),
    userMessage: toMessage(userMsg),
    assistantMessageId: assistantId,
    effort: effectiveEffort
  }
}

function messageEvidenceRootIds(context: string | null, field: 'attachmentNotes' | 'attachmentSourceIds'): string[] {
  try {
    const ids: unknown = context ? JSON.parse(context)?.[field] : []
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
export function send(request: ChatSendRequest): SendResult {
  if (request.context?.browserCaptureId && request.context.page?.owner) throw new Error('CONTEXT_OWNER_CONFLICT')
  const owner = request.context?.page?.owner,
    zh = getSettings().language.startsWith('zh'),
    page = owner?.type === 'today' ? captureTodayPage(owner, zh) : owner?.type === 'review' ? captureReviewPage(owner, zh) : undefined,
    captured = request.context?.browserCaptureId ? inputForChat(request.context.browserCaptureId, request) : page
  const previous = request.conversationId ? getConversation(request.conversationId) : null
  if (request.conversationId && !previous) throw new Error('Conversation not found')
  const replyParent =
    !request.conversationId && request.anchor?.parentType === 'message' && request.anchor.ownerId
      ? getConversation(request.anchor.ownerId)
      : null
  const projectId = previous ? (previous.projectId ?? null) : replyParent ? (replyParent.projectId ?? null) : (request.projectId ?? null)
  const project = projectId
    ? getDb()
        .select()
        .from(chatProjects)
        .where(and(eq(chatProjects.id, projectId), isNull(chatProjects.deletedAt)))
        .get()
    : null
  if (projectId && !project) throw new Error('Project not found')
  const readScope = resolveChatScopeIntent(getSqlite(), {
    conversationId: request.conversationId,
    projectId,
    requestedScope: request.scope
  })
  const input: ChatSend = { ...request, projectId, scope: readScope.scope }

  for (const id of input.attachments ?? []) {
    if (id.startsWith('note:')) {
      const note = noteReference(id.slice(5), input.conversationId)
      if (!note || note.deleted || note.error) throw new Error(note?.error ?? tr('附件已删除', 'Attachment deleted'))
    } else {
      const row = getDb().select().from(sources).where(eq(sources.id, id)).get()
      if (!row || row.deletedAt !== null) throw new Error(tr('附件已删除', 'Attachment deleted'))
      if (row.space === 'library' && row.aiExcluded) throw new Error(tr('这份资料设为不给 AI', 'This source is excluded from AI'))
    }
  }
  const normalized = {
    ...input,
    ...(page ? { context: { ...input.context!, page: { title: page.title, text: page.value, owner: input.context!.page!.owner } } } : {})
  }
  const model = prepareModel({ providerId: input.providerId, model: input.model, effort: input.effort })
  const result = chatStorage().transaction(() => sendInTransaction(normalized, readScope, model.effectiveEffort, captured))
  // Personal-store signals follow the committed chat owner; a failed chat
  // transaction must not leave a newly attributable personal record behind.
  if (input.skill === 'explain-concept' && !result.conversation.incognito && !hasPrivateAttachmentHistory(result.conversation.id)) {
    try {
      noteExplainRequest(
        result.conversation.id,
        input.anchor?.quote ?? input.context?.targets[0]?.quote,
        input.anchor?.quote ? input.anchor : input.context?.targets[0],
        captured
      )
    } catch {
      log.warn('[chat] record concept failed', 'CONCEPT_RECORD_FAILED')
    }
  }
  void generate(result.conversation.id, result.assistantMessageId, normalized, readScope, model, captured)
  return result
}

declare const evaluationTerminalBrand: unique symbol
export interface EvaluationChatTerminal {
  readonly [evaluationTerminalBrand]: true
}
export type EvaluationChatOutcome = Readonly<
  EvaluationChatIdentity & {
    status: 'done' | 'error' | 'stopped'
    traceRunId: string | null
    finishedAt: number
    reasonCode: string | null
  }
>
const evaluationTerminals = new WeakMap<
  EvaluationChatTerminal,
  { connection: Database.Database; outcome: EvaluationChatOutcome; messageHash: string }
>()

/** This Main-only entry creates the ordinary persistent chat owner. Frozen
 * gold and rubric never enter its prompt, history or read-tool arguments. */
export function prepareEvaluationChat(request: ChatSendRequest, lease: EvaluationCellLease) {
  const cell = assertEvaluationCellLease(lease),
    allowed = new Set(['conversationId', 'projectId', 'text', 'providerId', 'model', 'effort', 'scope', 'web', 'kind', 'incognito'])
  if (Object.keys(request).some((key) => !allowed.has(key))) throw new Error('EVALUATION_CHAT_INPUT_INVALID')
  const parsed = ChatSendSchema.parse(request),
    binding = cell.modelBinding,
    scope: ChatScope =
      cell.requestedScope === null
        ? { type: 'all' }
        : cell.requestedScope.length === 0
          ? { type: 'none' }
          : {
              type: 'items',
              notes: cell.requestedScope.filter((root) => root.entityType === 'note').map((root) => root.entityId),
              sources: cell.requestedScope.filter((root) => root.entityType === 'source').map((root) => root.entityId)
            }
  const scopeKey = (value: ChatScope) =>
    JSON.stringify(value.type === 'items' ? { ...value, notes: [...value.notes].sort(), sources: [...value.sources].sort() } : value)
  if (
    !binding ||
    getSqlite() !== cell.connection ||
    parsed.conversationId !== null ||
    parsed.projectId != null ||
    parsed.incognito === true ||
    (parsed.kind !== undefined && parsed.kind !== 'chat') ||
    (parsed.web !== undefined && parsed.web !== 'off') ||
    (parsed.scope !== undefined && scopeKey(parsed.scope) !== scopeKey(scope)) ||
    parsed.providerId !== binding.target.providerId ||
    parsed.model !== binding.target.model ||
    parsed.effort !== binding.target.effort ||
    payloadHash(parsed.text) !== cell.queryHash
  )
    throw new Error('EVALUATION_CHAT_INPUT_INVALID')
  const control = captureEvaluationChatControl({ referenceTime: cell.executionPolicy.referenceTime })
  if (!isDeepStrictEqual(control.descriptor, cell.executionPolicy)) throw new Error('EVALUATION_CHAT_CONTROL_CHANGED')
  const opened = currentRepresentationVault()
  if (opened.connection !== cell.connection || opened.vaultId !== cell.vaultId) throw new Error('EVALUATION_CHAT_VAULT_CHANGED')
  const storage = chatStorage(cell.connection),
    input: ChatSend = { ...parsed, scope, web: 'off', kind: 'chat', incognito: false },
    readScope = resolveChatScopeIntent(cell.connection, { conversationId: null, projectId: null, requestedScope: scope }),
    questionDependencies = cell.questionDependencyRoots.map((root) =>
      captureRootMetadataDependencies(opened, newId(), root, {
        evalPlanId: cell.evalPlanId,
        caseId: cell.caseId,
        questionInputHash: cell.questionInputHash
      })
    ),
    contextMessageIds: string[] = []
  const model = prepareModel({ providerId: input.providerId, model: input.model, effort: input.effort })
  const identity = storage.transaction(() => {
    assertEvaluationCellLease(lease)
    control.assertCurrent()
    const sent = sendInTransaction(input, readScope, model.effectiveEffort, undefined, {
        previousQuestions: cell.previousQuestions,
        contextMessageIds,
        questionDependencies
      }),
      actual = Object.freeze({
        conversationId: sent.conversation.id,
        userMessageId: sent.userMessage.id,
        assistantMessageId: sent.assistantMessageId,
        contextMessageIds: Object.freeze([...contextMessageIds])
      })
    bindEvaluationChatMessage(lease, actual)
    return actual
  })
  const user = storage.message(identity.userMessageId)!,
    graph = messageEvidenceDependencies(user.context, user.id, cell.connection)
  if (!graph) throw new Error('EVALUATION_QUESTION_DEPENDENCIES_INVALID')
  const assertQuestionCurrent = () => {
    const current = storage.message(user.id)
    if (
      getSqlite() !== cell.connection ||
      !current ||
      current.conversationId !== identity.conversationId ||
      current.role !== 'user' ||
      current.status !== 'done' ||
      current.content !== user.content ||
      current.context !== user.context ||
      !historyEvidenceDependenciesReadable(current.context, identity.conversationId, cell.connection)
    )
      throw new Error('EVALUATION_QUESTION_DEPENDENCIES_CHANGED')
  }
  const captured: ChatInputEvidence = {
    opened,
    graph,
    assertCurrent() {
      assertEvaluationCellLease(lease)
      control.assertCurrent()
      assertQuestionCurrent()
    },
    // The fixed reader checks its cell before the stream reaches this guard.
    assertStreamCurrent: assertQuestionCurrent
  }
  captured.assertCurrent()
  let started = false
  return Object.freeze({
    identity,
    async run(): Promise<EvaluationChatTerminal> {
      if (started) throw new Error('EVALUATION_CHAT_ALREADY_STARTED')
      started = true
      captured.assertCurrent()
      const turn: EvaluationTurn = {
        lease,
        modelBinding: binding,
        identity,
        signal: cell.signal,
        referenceTime: cell.executionPolicy.referenceTime,
        assertCurrent: captured.assertCurrent
      }
      await generate(identity.conversationId, identity.assistantMessageId, input, readScope, model, captured, turn)
      const message = storage.message(identity.assistantMessageId)
      if (
        running.has(identity.assistantMessageId) ||
        !message ||
        message.conversationId !== identity.conversationId ||
        message.role !== 'assistant' ||
        !['done', 'error', 'stopped'].includes(message.status)
      )
        throw new Error('EVALUATION_CHAT_NOT_TERMINAL')
      const recorded = JSON.parse(message.context ?? '{}').knowledgeTrace?.runId,
        trace =
          typeof recorded === 'string'
            ? (cell.connection
                .prepare(
                  `SELECT id FROM rag_runs WHERE id=? AND conversation_id=? AND message_id=? AND manifest_id=?
                    AND original_query_hash=? AND trace_payload_id IS NOT NULL AND trace_hash IS NOT NULL AND availability='available'`
                )
                .get(recorded, identity.conversationId, message.id, cell.manifestId, cell.queryHash) as { id: string } | undefined)
            : undefined,
        outcome: EvaluationChatOutcome = Object.freeze({
          ...identity,
          status: message.status as EvaluationChatOutcome['status'],
          traceRunId: trace?.id ?? null,
          finishedAt: Date.now(),
          reasonCode:
            message.status === 'error'
              ? 'EVALUATION_CHAT_FAILED'
              : message.status === 'stopped'
                ? 'EVALUATION_CHAT_STOPPED'
                : trace
                  ? null
                  : 'EVALUATION_CHAT_TRACE_UNAVAILABLE'
        }),
        token = Object.freeze(
          Object.defineProperty(Object.create(null), 'toJSON', {
            value() {
              throw new Error('EVALUATION_CHAT_TERMINAL_NOT_SERIALIZABLE')
            }
          })
        ) as EvaluationChatTerminal
      evaluationTerminals.set(token, { connection: cell.connection, outcome, messageHash: payloadHash(JSON.stringify(message)) })
      return token
    }
  })
}

/** Only a completed real generate() can issue this non-serializable receipt.
 * Reading a message DTO or copying these fields cannot manufacture one. */
export function readEvaluationChatTerminal(token: EvaluationChatTerminal): EvaluationChatOutcome {
  const owner = evaluationTerminals.get(token)
  if (!owner) throw new Error('EVALUATION_CHAT_TERMINAL_UNOWNED')
  const message = owner.connection.open ? chatStorage(owner.connection).message(owner.outcome.assistantMessageId) : null
  if (
    getSqlite() !== owner.connection ||
    running.has(owner.outcome.assistantMessageId) ||
    !message ||
    payloadHash(JSON.stringify(message)) !== owner.messageHash
  )
    throw new Error('EVALUATION_CHAT_TERMINAL_CHANGED')
  return owner.outcome
}

/** A new durable queue attempt may surface an actually interrupted old output.
 * This never issues a terminal receipt for the previous process or sends bytes. */
export function recoverEvaluationChatMessage(connection: Database.Database, messageId: string): void {
  if (getSqlite() !== connection || !connection.open || running.has(messageId)) throw new Error('EVALUATION_CHAT_STILL_RUNNING')
  const active = connection
    .prepare(
      `SELECT e.id FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id
        WHERE e.message_id=? AND e.status='interrupted' AND r.active_message_id IS NOT e.message_id`
    )
    .all(messageId)
  if (active.length !== 1) throw new Error('EVALUATION_CHAT_RECOVERY_UNOWNED')
  const storage = chatStorage(connection),
    message = storage.message(messageId)
  if (!message || message.role !== 'assistant') throw new Error('EVALUATION_CHAT_RECOVERY_UNOWNED')
  if (message.status !== 'streaming') return
  storage.updateMessage(messageId, { status: 'stopped', error: 'EVALUATION_CHAT_INTERRUPTED', updatedAt: Date.now() })
  emit('chat:done', { message: toMessage(storage.message(messageId)!) })
}

function generate(
  conversationId: string,
  messageId: string,
  input: ChatSend,
  readScope: ResolvedChatScope,
  preparedModel: ReturnType<typeof prepareModel>,
  captured?: ChatInputEvidence,
  evaluation?: EvaluationTurn
): Promise<void> {
  const kind = chatStorage().conversation(conversationId)?.kind ?? 'chat'
  return withRun(
    {
      ...(evaluation ? { id: assertEvaluationCellLease(evaluation.lease).executionAttemptId } : {}),
      purpose: evaluation ? 'knowledge.evaluate' : kind,
      caller: evaluation ? 'job' : 'assistant',
      conversationId,
      messageId,
      perRun: evaluation ? evaluation.modelBinding.maxCost : perRunLimit()
    },
    () => generateRun(conversationId, messageId, input, readScope, preparedModel, captured, evaluation)
  )
}

/** 办事工具创建的对象：步骤上给出“查看”入口 */
const CREATED: Record<string, NonNullable<AgentStep['link']>['type']> = {
  task_create: 'task',
  note_create: 'note',
  action_create: 'action',
  goal_create: 'goal',
  inbox_add: 'inbox',
  source_digest: 'note'
}
function createdLink(tool: string, output: unknown): Pick<AgentStep, 'link'> {
  if (tool === 'plan_list' && typeof output === 'string') {
    const id = /"goalId":"([0-9a-f-]{36})"/.exec(output)?.[1]
    if (id) return { link: { type: 'goal', id } }
  }
  const type = CREATED[tool]
  const id = type && typeof output === 'string' ? /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(output)?.[0] : null
  return id ? { link: { type, id } } : {}
}

/** 完成时窗口不在前台、且耗时较长：发系统通知 */
function notifyDone(conversationId: string, title: string, zh: boolean): void {
  const win = getMainWindow()
  if (!win || win.isFocused() || !Notification.isSupported()) return
  const n = new Notification({ title: zh ? '积微助手已完成' : 'Jiwei Assistant is done', body: title.slice(0, 80) })
  n.on('click', () => {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    emit('nav:chat', { conversationId })
  })
  n.show()
}

/** ask_user 的问题与选项 → 步骤上的选择卡片 */
function choicesOf(input: unknown): AgentStep['choices'] {
  const i = (input ?? {}) as { question?: unknown; options?: unknown }
  const options = Array.isArray(i.options) ? i.options.filter((o): o is string => typeof o === 'string').slice(0, 5) : []
  return options.length ? { question: String(i.question ?? ''), options } : undefined
}

/** 助手可用的全部工具：内置 + 办事 + 外部 MCP，统一套上权限、确认与审计 */
async function agentTools(
  session: AgentSession,
  chat: { providerId: string; model: string },
  signal: AbortSignal,
  onStep: (id: string, patch: Partial<AgentStep>, call: { tool: string; input: unknown }) => void,
  digest: {
    preparing: () => void
    scheduled: (receipt: DigestHandoff, toolCallId: string) => void
    completed: (name: string, toolCallId: string) => void
  },
  evaluation?: EvaluationTurn
): Promise<ToolSet> {
  const zh = session.zh
  const tools: ToolSet = buildTools(session)
  const meta: Record<string, ToolMeta> = { ...BUILTIN_META }
  if (!evaluation) {
    const web = buildWebTools(session)
    Object.assign(tools, web.tools)
    Object.assign(meta, web.meta)
  }
  for (const name of Object.keys(tools)) if (isProposalTool(name)) meta[name] = { level: 'write', proposal: true }
  if (
    session.scope.type !== 'none' ||
    session.attachmentSourceIds?.length ||
    session.projectSourceIds?.notes.length ||
    session.projectSourceIds?.sources.length
  ) {
    if (!evaluation) {
      const doing = buildDoTools(zh, {
        sourceIds: conversationAttachmentIds(session.conversationId),
        privateAttachments: hasPrivateAttachmentHistory(session.conversationId),
        notesOnly: session.scope.type === 'none',
        readSession: session.readSession,
        evidenceDependencies: () => sessionEvidenceDependencies(session),
        conversationId: session.conversationId,
        onActionEvidence: (input) => includeActionEvidence(session, input),
        retainActionEvidence: (input) => includeActionEvidence(session, input),
        onMistakeEvidence: (input) => includeMistakeEvidence(session, input),
        onPlanEvidence: (input) => {
          ;(session.contextInputs ??= []).push(input)
        },
        onExternalInput: (input) => {
          ;(session.contextInputs ??= []).push(input)
        },
        assertContextCurrent: () => assertSessionContextCurrent(session),
        onActionCompleted: (id) => completeSessionActionEvidence(session, id)
      })
      Object.assign(tools, doing.tools)
      Object.assign(meta, doing.meta)
    }
    // 范围：先问、整份资料交给后台（v0.7.6）
    const scope = buildScopeTools(zh, {
      ...chat,
      readSession: session.readSession,
      onDigestScheduled: digest.scheduled,
      onDigestPreparing: digest.preparing,
      conversationId: session.conversationId,
      ...(session.scope.type !== 'all'
        ? {
            sourceIds: [
              ...new Set([
                ...(session.scope.type === 'items' ? session.scope.sources : []),
                ...(session.attachmentSourceIds ?? []),
                ...(session.projectSourceIds?.sources ?? [])
              ])
            ]
          }
        : {})
    })
    Object.assign(tools, scope.tools)
    Object.assign(meta, scope.meta)
    if (!evaluation && !session.incognito && !session.suppressAttachmentMemory && session.scope.type !== 'none') {
      const mcp = await assistantMcpTools(zh, {
        onInput: (capture) => {
          ;(session.contextInputs ??= []).push(capture)
        }
      })
      Object.assign(tools, mcp.tools)
      Object.assign(meta, mcp.meta)
    }
  }
  if (evaluation) {
    const allowed = new Set(['knowledge_search', 'note_read', 'source_read', 'source_outline'])
    for (const name of Object.keys(tools)) if (!allowed.has(name)) delete tools[name]
    for (const name of Object.keys(meta)) if (!allowed.has(name)) delete meta[name]
  }
  return guardTools(tools, meta, {
    zh,
    caller: 'assistant',
    onCompleted: digest.completed,
    readSession: session.readSession,
    conversationId: session.conversationId,
    messageId: session.messageId,
    signal,
    label: (name, input) => stepLabel(name, input, zh).label,
    onApproval: (id, approval, call) =>
      onStep(id, { approval, status: approval.state === 'pending' ? 'waiting' : approval.state === 'allowed' ? 'running' : 'denied' }, call)
  })
}

async function generateRun(
  conversationId: string,
  messageId: string,
  input: ChatSend,
  readScope: ResolvedChatScope,
  preparedModel: ReturnType<typeof prepareModel>,
  captured?: ChatInputEvidence,
  evaluation?: EvaluationTurn
): Promise<void> {
  const db = getDb(),
    storage = chatStorage()
  const ctrl = new AbortController()
  const endOutput = storage.beginOutput(messageId, ctrl)
  let assertContextInputs = (_streaming?: boolean): void => {}
  const assertOutput = (): void => {
    if (!storage.outputAlive(messageId)) throw new Error('CHAT_LIFETIME_ENDED')
    ctrl.signal.throwIfAborted()
    evaluation?.assertCurrent()
    assertContextInputs()
  }
  running.set(messageId, { controller: ctrl })
  const t0 = Date.now()
  let content = ''
  let reasoning = ''
  let citations: Citation[] = []
  const steps: AgentStep[] = []
  const recordReply = recordSelectionStream()
  let recoveringRecordAnswer = false
  let recoveryText = ''
  let preparedCatalog: { block: string; rows: RecordAnswerRow[] } | undefined
  let availableRecordRows: RecordAnswerRow[] = []
  let modelToolStarted = false
  const handoffAbort = new AbortController()
  const toolSignal = AbortSignal.any([ctrl.signal, handoffAbort.signal])
  const handoffState: { current: { receipt: DigestHandoff; toolCallId: string; completed: boolean } | null } = { current: null }
  const conv = storage.requireConversation(conversationId)
  const special = conv.kind === 'feynman' || conv.kind === 'reflection'
  const uiSettings = getSettings().ai.ui ?? UI_DEFAULTS
  const providerKind = getProviderRow(input.providerId).kind as ProviderKind
  const uiMode = uiModeFor(conv.kind, providerKind, uiSettings)
  const initialCaps = capsFor(input.providerId, input.model)
  let contextLength = initialCaps.context
  let contextRetried = false
  // 仅未打包、显式启用的评测可切换 E5 档位；产品默认始终来自集中常量。
  const experiment = !app.isPackaged && process.env.JIWEI_RAG_EVAL ? process.env.JIWEI_RAG_FULL_SOURCE_MAX_TOKENS : undefined
  const fullCeiling =
    experiment === 'window40' ? Infinity : ['0', '60000', '200000'].includes(experiment ?? '') ? Number(experiment) : FULL_SOURCE_MAX_TOKENS
  const fullLocal = !app.isPackaged && process.env.JIWEI_TEST_NETWORK === '1' && process.env.JIWEI_TEST_UI_FULL === '1'
  const localUi = providerKind === 'ollama' && !fullLocal
  const effectiveMode = evaluation ? 'off' : ((conv.web as WebMode | null) ?? getSettings().retrieval.mode)
  const privacyInput = { ...input, ...(conv.anchor ? { anchor: JSON.parse(conv.anchor) as Anchor } : {}) }
  const zh = getSettings().language.startsWith('zh')
  const queryInputs: NonNullable<AgentSession['contextInputs']> = captured ? [captured] : []
  const session: AgentSession = {
    zh,
    model: input.model,
    tier: capsFor(input.providerId, input.model).tier,
    vision: capsFor(input.providerId, input.model).vision,
    scope: input.scope,
    projectId: conv.projectId ?? null,
    memoryProjectId: memoryProjectId(conversationId),
    incognito: conv.incognito,
    conversationId,
    messageId,
    hits: [],
    skills: input.skill ? [input.skill] : [],
    contextInputs: [...queryInputs],
    web: {
      gate: { status: 'not-allowed', offerTools: false, preSearch: false, timeSensitive: false, explicitAsk: false, coverage: 'none' },
      searches: 0,
      reads: 0,
      allowedUrls: new Set(),
      pageGuards: new Map(),
      userText: input.text
    }
  }
  captured?.actions?.forEach((input) => includeActionEvidence(session, input))
  let attachmentTurn: AttachmentTurn = { section: '', full: [], images: [], sentIds: [], sourceIds: [] }
  assertContextInputs = (streaming = false) =>
    session.contextInputs?.forEach((capture) => {
      if (streaming && capture.assertStreamCurrent) capture.assertStreamCurrent()
      else capture.assertCurrent()
    })
  let projectTurn: ProjectTurn = { section: '', full: [], items: [] }
  const initialProjectItems = conversationProjectSources(conversationId)
  session.projectSourceIds = {
    notes: initialProjectItems.filter((s) => s.itemType === 'note').map((s) => s.itemId),
    sources: initialProjectItems.filter((s) => s.itemType === 'source').map((s) => s.itemId)
  }
  const projectPrivateIds = initialProjectItems.filter((s) => s.private).map((s) => s.itemId)
  const assertProjectSources = (): void => {
    const current = conversationProjectSources(conversationId)
    if (initialProjectItems.some((s) => !current.some((c) => c.itemId === s.itemId && c.itemType === s.itemType)))
      throw new Error(zh ? '项目来源权限已改变，已停止后续请求' : 'Project source access changed; further requests stopped')
  }
  session.attachmentSourceIds = conversationAttachments(conversationId)
    .filter((a) => !a.sourceId.startsWith('note:') && !a.deleted && canReadSource(a.sourceId, conversationId))
    .map((a) => a.sourceId)
  session.suppressAttachmentMemory = hasAttachmentHistory(conversationId)
  session.memoryBlocked = memoryBlocked(conversationId)
  session.retrieveAttachments = async (query, filters, limit, opts) => {
    assertOutput()
    assertProjectSources()
    const projectItems = conversationProjectSources(conversationId)
    const priorityIds = {
      notes: projectItems.filter((s) => s.itemType === 'note').map((s) => s.itemId),
      sources: projectItems.filter((s) => s.itemType === 'source').map((s) => s.itemId)
    }
    const ids = conversationAttachments(conversationId)
      .filter((a) => !a.sourceId.startsWith('note:') && !a.deleted && canReadSource(a.sourceId, conversationId))
      .map((a) => a.sourceId)
    const scope: ChatScope =
      input.scope.type === 'all'
        ? input.scope
        : {
            type: 'items',
            notes: input.scope.type === 'items' ? input.scope.notes : [],
            sources: [
              ...new Set([
                ...(input.scope.type === 'items' ? input.scope.sources : []),
                ...ids,
                ...(opts?.includeNotes ? (opts.sourceIds ?? []) : [])
              ])
            ]
          }
    return retrieve(
      query,
      scope,
      limit,
      filters,
      session.preferSource,
      { sourceIds: [...new Set([...ids, ...projectItems.filter((s) => s.private).map((s) => s.itemId)])] },
      { ...opts, priorityIds, readSession: session.readSession }
    )
  }
  const initialMemoryProject = memoryProjectId(conversationId)
  const stopProjectGuard = onMainEvent('chatProjects:changed', () => {
    const latest = getConversation(conversationId)
    if (
      !latest ||
      (latest.projectId && !conversationProject(conversationId)) ||
      (latest.projectId ?? null) !== (conv.projectId ?? null) ||
      memoryProjectId(conversationId) !== initialMemoryProject
    )
      ctrl.abort()
  })
  const stopAttachmentGuard = onMainEvent('attachments:changed', () => {
    if (attachmentTurn.sourceIds.some((id) => !canReadSource(id, conversationId))) ctrl.abort()
    try {
      assertProjectSources()
    } catch {
      ctrl.abort()
    }
  })
  let lastFlush = 0
  let traceOwner: ChatTraceOwner | null = null
  let handoffTraceReceipt: ReturnType<ChatTraceOwner['finish']> | undefined
  let finalizeReadingState: (() => void) | undefined
  let answerModelCheck: AnswerModelCheck | undefined
  const optionalKnowledgeModelGuard = (option: 'modelQueryRewrite' | 'modelAnswerSupport'): (() => void) | null => {
    if (special || evaluation || session.incognito || !getSettings(storage.connection).retrieval[option]) return null
    const providerVersion = getProviderRow(input.providerId, storage.connection).updatedAt
    return () => {
      assertOutput()
      if (getSqlite() !== storage.connection) throw new Error('CHAT_VAULT_CHANGED')
      const provider = getProviderRow(input.providerId, storage.connection)
      if (
        !getSettings(storage.connection).retrieval[option] ||
        !provider.enabled ||
        provider.updatedAt !== providerVersion ||
        storage.requireConversation(conversationId).incognito ||
        hasPrivateAttachmentHistory(conversationId)
      )
        throw new Error('KNOWLEDGE_MODEL_HELP_DISABLED')
      requireRecordingCloudAccess(privacyInput, conversationId)
    }
  }
  const readCoverage = (): Record<string, unknown> => {
    const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
    return (evaluation ? metadata.modelTransport?.evaluationEvidenceCoverage : metadata.evidenceCoverage) ?? {}
  }
  const writeCoverage = (value: Record<string, unknown>): void => {
    const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
    storage.updateMessage(messageId, {
      context: JSON.stringify({
        ...metadata,
        ...(evaluation
          ? { modelTransport: { ...metadata.modelTransport, evaluationEvidenceCoverage: value } }
          : { evidenceCoverage: value })
      })
    })
  }
  const recordFinalReadingState = (): void => {
    const record = finalizeReadingState
    finalizeReadingState = undefined
    if (!record || !storage.outputAlive(messageId)) return
    try {
      record()
    } catch {
      // An ended authority or collector failure cannot turn prepared inputs into
      // read evidence, nor prevent the original error/stop from settling.
      writeCoverage({ inputBasis: 'not_collected', reasonCode: 'READING_STATE_UNAVAILABLE' })
    }
  }
  const ledgerFailure = (reasonCode: 'LEDGER_PERSISTENCE_FAILED' | 'LEDGER_RETIREMENT_FAILED' | 'READ_AUTHORITY_ENDED'): void => {
    if (!storage.outputAlive(messageId)) return
    const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
    storage.updateMessage(messageId, {
      context: JSON.stringify({
        ...metadata,
        modelTransport: {
          ...metadata.modelTransport,
          citationLedger: {
            schemaVersion: 'message-citation-retention-v1',
            state: reasonCode === 'READ_AUTHORITY_ENDED' ? 'not_retained' : 'partial',
            reasonCode
          },
          evidenceRetention: { state: 'not_retained', reasonCode: 'EVIDENCE_RETENTION_FAILED' }
        }
      })
    })
  }
  const activeRun = running.get(messageId)
  if (activeRun?.controller === ctrl)
    activeRun.beforeAbort = () => {
      if (handoffState.current?.completed) return
      // A user stop must capture accepted members while the reader is still live,
      // before branch retirement and AbortSignal end its read authority.
      recordFinalReadingState()
      if (!session.citationLedger) return
      try {
        session.citationLedger.beginBranch()
        session.citationLedger.retain([])
      } catch {
        ledgerFailure(session.readSession?.released ? 'READ_AUTHORITY_ENDED' : 'LEDGER_PERSISTENCE_FAILED')
      }
    }
  const flush = (force = false): void => {
    if (!storage.outputAlive(messageId) || (!force && Date.now() - lastFlush < 400)) return
    lastFlush = Date.now()
    storage.flushOutputProgress(messageId, {
      content,
      reasoning: reasoning || null,
      steps: steps.length ? JSON.stringify(steps) : null,
      updatedAt: Date.now()
    })
  }
  const finish = (status: 'done' | 'error' | 'stopped', error: string | null, usage: ChatMessage['usage']): void => {
    if (!storage.outputAlive(messageId)) return
    if (!handoffState.current?.completed) recordFinalReadingState()
    // 有的模型会把工具返回的 <external-data> 原样复述进回答：保存前去掉（工具结果在步骤里能看到）
    content = cleanContent(content)
    const uiText: string[] = []
    if (status === 'done' || status === 'stopped')
      for (const fence of scanUiFences(content)) {
        let type = 'unknown',
          ok = false,
          error = ''
        try {
          const value: unknown = parseUiJson(fence.code)
          if (value && typeof value === 'object' && UI_TYPES.some((item) => item.type === (value as { type?: unknown }).type))
            type = (value as { type: string }).type
          const parsed = parseUiNode(value)
          if (fence.closed && parsed.ok) {
            ok = true
            uiText.push(uiToText(parsed.node))
          } else error = parsed.ok ? 'unfinished' : 'invalid-node'
        } catch {
          error = 'json'
        }
        log.info('[ui] type=%s ok=%s err=%s model=%s', type, ok, error, input.model)
      }
    db.transaction((tx) => {
      if (status === 'stopped' && session.citationLedger && !handoffState.current?.completed) {
        try {
          session.citationLedger.retireRetainedBranch()
        } catch {
          ledgerFailure(session.readSession?.released ? 'READ_AUTHORITY_ENDED' : 'LEDGER_RETIREMENT_FAILED')
        }
      }
      if ((status === 'done' || status === 'error') && !handoffState.current?.completed && session.citationLedger && session.readSession) {
        try {
          if (status === 'error') {
            session.readSession.assertCurrent()
            session.citationLedger.beginBranch()
            citations = []
          }
          citations = session.citationLedger.retain(citations)
        } catch {
          // A storage fault cannot certify retention. Live authority failure must
          // still stop the output rather than being hidden as a collector fault.
          if (status === 'done') session.readSession.assertCurrent()
          ledgerFailure(session.readSession.released ? 'READ_AUTHORITY_ENDED' : 'LEDGER_PERSISTENCE_FAILED')
        }
      }
      const trace = handoffTraceReceipt ?? traceOwner?.finish(status, status === 'done' ? citations.map((citation) => citation.n) : [])
      if (trace) {
        const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
        storage.updateMessage(messageId, { context: JSON.stringify({ ...metadata, knowledgeTrace: trace }) })
      }
      storage.finishOutput(messageId, {
        content,
        uiText: uiText.length ? uiText.join('\n\n') : null,
        reasoning: reasoning || null,
        citations: JSON.stringify(citations),
        skill: session.skills[0] ?? null,
        steps: steps.length ? JSON.stringify(steps) : null,
        usage: usage ? JSON.stringify(usage) : null,
        status,
        error,
        updatedAt: Date.now()
      })
      if (status === 'done' && !session.incognito) {
        for (const c of citations) {
          if (c.parentType !== 'web' || !c.parentId || c.parentId.startsWith('tmp-')) continue
          if (!tx.select({ id: webPages.id }).from(webPages).where(eq(webPages.id, c.parentId)).get()) continue
          tx.insert(webPageRefs)
            .values({ pageId: c.parentId, messageId, conversationId, createdAt: Date.now() })
            .onConflictDoNothing()
            .run()
        }
      }
    })
    session.readSession?.release()
    storage.updateConversation(conversationId, { updatedAt: Date.now() })
    stopAttachmentGuard()
    stopProjectGuard()
    running.delete(messageId)
    emit('chat:done', { message: toMessage(storage.message(messageId)!) })
  }
  const pushStep = (step: AgentStep): void => {
    if (!storage.outputAlive(messageId)) return
    const i = steps.findIndex((x) => x.id === step.id)
    if (i >= 0) steps[i] = step
    else steps.push(step)
    emit('chat:step', { messageId, conversationId, step })
    flush(true)
  }

  // 费曼练习：AI 扮演学生，只追问；不检索、不用工具，参考资料固定在系统提示中
  let feynman = conv.kind === 'feynman' ? parseMeta(conv.meta) : null
  // 复盘追问：素材包固定在系统提示中，当前复盘正文随本轮消息发送
  let coach = conv.kind === 'reflection' && conv.meta ? (JSON.parse(conv.meta) as CoachMeta) : null
  const abortEvaluation = () => stop(messageId)
  evaluation?.signal.addEventListener('abort', abortEvaluation, { once: true })
  try {
    if (evaluation?.signal.aborted) abortEvaluation()
    assertOutput()
    const relation = JSON.parse(storage.message(messageId)?.context ?? '{}') as {
      userMessageId?: string
      previousUserMessageId?: string | null
    }
    const currentUser = relation.userMessageId ? storage.message(relation.userMessageId) : null,
      previousUser = relation.previousUserMessageId ? storage.message(relation.previousUserMessageId) : null
    if (
      !currentUser ||
      currentUser.role !== 'user' ||
      currentUser.conversationId !== conversationId ||
      currentUser.content !== input.text ||
      (relation.previousUserMessageId &&
        (!previousUser ||
          previousUser.role !== 'user' ||
          previousUser.conversationId !== conversationId ||
          previousUser.createdAt >= currentUser.createdAt))
    )
      throw new Error('QUERY_TURN_RELATION_INVALID')
    const previousUserText = previousUser?.content,
      previousFollowup = previousUser && queryRelation(input.text, previousUser.content) === 'followup' ? previousUser : null
    const ancestors: { ref: string; text: string }[] = []
    const bindQueryMessage = (message: MsgRow): void => {
      if (!messageContextNeedsEvidence(message.context)) return
      const graph = messageEvidenceDependencies(message.context, message.id, storage.connection)
      if (!graph) throw new Error('QUERY_HISTORY_INPUT_UNAVAILABLE')
      const proof = {
        graph,
        assertCurrent(): void {
          const actual = storage.message(message.id)
          if (
            getSqlite() !== storage.connection ||
            !actual ||
            actual.content !== message.content ||
            actual.context !== message.context ||
            !attachmentHistoryReadable(message.context, conversationId, storage.connection)
          )
            throw new Error('QUERY_HISTORY_INPUT_UNAVAILABLE')
        }
      }
      proof.assertCurrent()
      queryInputs.push(proof)
      session.contextInputs!.push(proof)
    }
    if (previousFollowup) {
      bindQueryMessage(previousFollowup)
      let child = previousFollowup
      while (true) {
        const parentId = (JSON.parse(child.context ?? '{}') as { previousUserMessageId?: string | null }).previousUserMessageId
        if (!parentId) break
        const parent = storage.message(parentId)
        if (!parent || parent.role !== 'user' || parent.conversationId !== conversationId || parent.createdAt >= child.createdAt)
          throw new Error('QUERY_TURN_RELATION_INVALID')
        if (queryRelation(child.content, parent.content) !== 'followup') break
        if (ancestors.length >= 128)
          throw new Error(
            tr(
              '追问链过长，请明确本次的问题与资料范围。',
              'This followup chain is too long; specify the current question and source scope.'
            )
          )
        bindQueryMessage(parent)
        ancestors.push({ ref: parent.id, text: parent.content })
        child = parent
      }
    }
    let rewrites: string[] = []
    const rewriteGuard = input.scope.type !== 'none' || initialProjectItems.length ? optionalKnowledgeModelGuard('modelQueryRewrite') : null
    if (rewriteGuard) {
      const assertUserInput = (expected: MsgRow) => {
        const actual = storage.message(expected.id)
        if (!actual || actual.content !== expected.content || actual.context !== expected.context)
          throw new Error('QUERY_HISTORY_INPUT_UNAVAILABLE')
      }
      rewrites = await rewriteKnowledgeQuery({
        text: input.text,
        previous: previousFollowup?.content ?? null,
        providerId: input.providerId,
        model: input.model,
        signal: ctrl.signal,
        guard: () => {
          rewriteGuard()
          assertUserInput(currentUser)
          if (previousFollowup) assertUserInput(previousFollowup)
        }
      })
      assertOutput()
    }
    if (coach) {
      coach = ensureCoachMaterial(conversationId, coach, {
        includePersonal: !session.incognito,
        onInput: (capture) => {
          ;(session.contextInputs ??= []).push(capture)
          capture.actionInputs.forEach((input) => includeActionEvidence(session, input))
        }
      })
    }
    const reflectionNoteId = coach ? getReflection(coach.reflectionId)?.noteId : null
    if (!special || feynman || coach) {
      const opened = currentRepresentationVault()
      const refs = [
        ...(input.scope.type === 'items'
          ? [
              ...input.scope.notes.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'note' as const, entityId })),
              ...input.scope.sources.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'source' as const, entityId }))
            ]
          : []),
        ...(input.context?.viewport && ['source', 'note'].includes(input.context.viewport.parentType)
          ? [
              {
                vaultId: opened.vaultId,
                entityType: input.context.viewport.parentType as 'source' | 'note',
                entityId: input.context.viewport.parentId
              }
            ]
          : []),
        ...(feynman?.noteId ? [{ vaultId: opened.vaultId, entityType: 'note' as const, entityId: feynman.noteId }] : []),
        ...(reflectionNoteId ? [{ vaultId: opened.vaultId, entityType: 'note' as const, entityId: reflectionNoteId }] : []),
        ...initialProjectItems.map((item) => ({ vaultId: opened.vaultId, entityType: item.itemType, entityId: item.itemId })),
        ...conversationAttachments(conversationId)
          .filter((a) => !a.deleted)
          .map((a) => ({
            vaultId: opened.vaultId,
            entityType: a.sourceId.startsWith('note:') ? ('note' as const) : ('source' as const),
            entityId: a.sourceId.replace(/^note:/, '')
          })),
        ...(input.context?.noteId ? [{ vaultId: opened.vaultId, entityType: 'note' as const, entityId: input.context.noteId }] : []),
        ...(input.context?.sourceId ? [{ vaultId: opened.vaultId, entityType: 'source' as const, entityId: input.context.sourceId }] : []),
        ...(input.context?.targets ?? [])
          .filter((a) => a.parentType === 'note' || a.parentType === 'source')
          .map((a) => ({ vaultId: opened.vaultId, entityType: a.parentType as 'note' | 'source', entityId: a.parentId }))
      ]
      session.readSession = createRequestReadSession(
        opened,
        {
          requestedHardScope: coach
            ? reflectionNoteId
              ? [{ vaultId: opened.vaultId, entityType: 'note', entityId: reflectionNoteId }]
              : []
            : intentHardScope(readScope.intent, opened.vaultId),
          currentSupplements: evaluation ? [] : refs,
          conversationId,
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: []
        },
        {
          signal: ctrl.signal,
          inputGuard: () => queryInputs.forEach((proof) => proof.assertCurrent()),
          ...(evaluation ? { fixedManifest: evaluation.lease } : {}),
          ...(!special
            ? {
                traceSink: {
                  detail: evaluation || getSettings(opened.connection).retrieval.detailedTraces === true ? 'detailed' : 'summary',
                  emit: (event) => traceOwner?.retrieval(event)
                }
              }
            : {}),
          query: {
            text: input.text,
            ref: currentUser.id,
            ancestors,
            ...(rewrites.length ? { rewrites } : {}),
            ...(previousUser ? { previous: { ref: previousUser.id, text: previousUser.content } } : {})
          }
        }
      )
      if (!special) {
        const provider = getProviderRow(input.providerId)
        traceOwner = beginChatTrace(
          session.readSession,
          messageId,
          payloadHash(
            JSON.stringify({
              kind: provider.kind,
              baseUrl: provider.baseUrl,
              model: input.model,
              effort: input.effort,
              modelCaps: provider.modelCaps,
              sendEffort: provider.sendEffort
            })
          ),
          () =>
            session.hits.some((hit) => hit.parentType === 'web')
              ? null
              : session.hits.flatMap((hit) =>
                  hit.parentType === 'source' || hit.parentType === 'note'
                    ? [{ vaultId: session.readSession!.vaultId, entityType: hit.parentType, entityId: hit.parentId }]
                    : []
                )
        )
      }
    }
    requireRecordingCloudAccess(privacyInput, conversationId)
    if (feynman) {
      feynman = await ensureReference(conversationId, feynman, session.readSession!)
      ;(session.contextInputs ??= []).push({
        graph: feynman.referenceDependencies!,
        assertCurrent: () => session.readSession!.assertCurrent(),
        assertStreamCurrent: () => assertReadSessionStreamCurrent(session.readSession!)
      })
    }
    assertOutput()
    let ctx = special ? { text: '', query: '' } : resolveContext(input.context, zh, conversationId, session.readSession)
    const metadataInputs = new Map<string, ReturnType<typeof captureScopedRootMetadataInput>>()
    const includeSourceMetadata = (type: 'note' | 'source', id: string, metadata: unknown): void => {
      const reader = session.readSession!,
        rootRef = { vaultId: reader.vaultId, entityType: type, entityId: id },
        key = JSON.stringify([rootRef, metadata]),
        known = metadataInputs.get(key)
      if (known) {
        reader.assertCurrent()
        known.assertCurrent()
        return
      }
      const captured = captureScopedRootMetadataInput(reader, rootRef, metadata)
      ;(session.contextInputs ??= []).push(captured)
      metadataInputs.set(key, captured)
    }
    // The session owns immutable originals and constraints; selections and tool
    // queries are retrieval-only supplements, never replacements for them.
    const query = [session.readSession?.queryPlan?.queryVariants[0]?.query ?? input.text, ctx.query].filter(Boolean).join('\n')
    session.preferSource = 'sourceId' in ctx ? ctx.sourceId : null
    attachmentTurn = special
      ? attachmentTurn
      : await prepareAttachmentTurn(
          conversationId,
          input.text,
          zh,
          uiMode,
          session.vision ?? false,
          session.readSession!,
          includeSourceMetadata
        )
    assertOutput()
    // Evaluation captures prove the frozen question's authority and add no page evidence.
    // Cloud retrieval evaluations must still exercise their frozen embedding configuration.
    const focusedQuestion =
      !conv.projectId &&
      !input.skill &&
      !input.images?.length &&
      (!captured || (evaluation && !session.readSession?.evaluationCloudEmbeddingQuote))
        ? input.text
        : undefined
    const sourceEvidenceForTurn = (): FullSourceEvidence =>
      special
        ? { sourceIds: [], full: false, hits: [], implicit: false, sourceStates: [] }
        : fullSourceEvidence(
            input.context,
            input.scope,
            session.attachmentSourceIds ?? [],
            session.readSession!,
            contextLength,
            fullCeiling,
            focusedQuestion
          )
    let sourcePlan = sourceEvidenceForTurn()
    // 全文已包含资料所有片段，检索只补笔记；长资料在明确的集合内检索。
    // 只因“正在看”而选中的资料不收窄全库检索；与全文重复的片段在下方去重。
    const retrievalOpts = sourcePlan.implicit
      ? {}
      : sourcePlan.full
        ? { notesOnly: true }
        : sourcePlan.sourceIds.length
          ? { sourceIds: sourcePlan.sourceIds, includeNotes: true }
          : {}
    let retrievalOutcome: RetrievalResult | null =
      special || sourcePlan.focusedCell || (input.scope.type === 'none' && !sourcePlan.sourceIds.length && !initialProjectItems.length)
        ? null
        : await session.retrieveAttachments(query, {}, 8, retrievalOpts)
    assertOutput()
    const preparedFull = [...attachmentTurn.full]
    const preparedSent = [...attachmentTurn.sentIds]
    const budgetShortAttachments = (): void => {
      let budget = shortAttachmentBudget(contextLength, initialCaps.contextSource === 'manual' || contextRetried, fullCeiling)
      attachmentTurn.full = preparedFull.filter((f) => {
        const tokens = estimateTokens(f.text)
        if (tokens > budget) return false
        budget -= tokens
        return true
      })
      const prepared = new Set(preparedFull.map((f) => f.sourceId))
      attachmentTurn.sentIds = preparedSent.filter((id) => !prepared.has(id) || attachmentTurn.full.some((f) => f.sourceId === id))
    }
    requireRecordingCloudAccess(privacyInput, conversationId)
    ctx = special ? { text: '', query: '' } : resolveContext(input.context, zh, conversationId, session.readSession)
    let kbHits = filterCloudHits(retrievalOutcome?.hits ?? [], conversationId)
    const integrityFor = session.readSession ? createSourceIntegrityTracker(session.readSession) : () => []
    const assess = (hits: readonly SearchHit[]) => {
      const knowledge = hits.filter((hit) => hit.parentType !== 'web')
      return assessEvidenceCoverage(session.readSession?.queryPlan, knowledge, integrityFor(knowledge))
    }
    let evidenceAssessment = assess(kbHits)
    let evidenceStopReason: EvidenceStopReason | 'not_applicable' = 'not_applicable'
    let supplementCalls = 0,
      supplementAdded = 0
    const initialExplicit = special
      ? []
      : filterCloudHits([...sourcePlan.hits, ...attachmentTurn.full.flatMap((item) => item.hits)], conversationId)
    if (!special && retrievalOutcome && session.readSession?.queryPlan) {
      const supplemented = await supplementEvidence({
        plan: session.readSession.queryPlan,
        hits: [...initialExplicit, ...kbHits],
        integrity: integrityFor,
        guard: () => {
          assertOutput()
          ctrl.signal.throwIfAborted()
          session.readSession!.assertCurrent()
          assertProjectSources()
        },
        search: async ({ facetId, query: facetQuery, deadline }) => {
          const result = await session.retrieveAttachments!(facetQuery, {}, 8, {
            ...retrievalOpts,
            focusFacetIds: [facetId],
            signal: ctrl.signal,
            deadline,
            vectorTimeoutMs: Math.max(1, Math.floor(deadline - performance.now()))
          })
          return filterCloudHits(result.hits, conversationId)
        }
      })
      const explicitKeys = new Set(initialExplicit.map(coverageEvidenceKey))
      kbHits = supplemented.hits.filter((hit) => !explicitKeys.has(coverageEvidenceKey(hit)))
      evidenceAssessment = supplemented.assessment
      evidenceStopReason = supplemented.stopReason
      supplementCalls = supplemented.calls
      supplementAdded = supplemented.added
    }
    const evidenceIds = [
      ...new Set([
        ...(session.attachmentSourceIds ?? []),
        ...(session.projectSourceIds?.sources ?? []),
        ...sourcePlan.sourceIds,
        ...kbHits.filter((h) => h.parentType === 'source').map((h) => h.parentId)
      ])
    ]
    // Evaluation sources belong to the evidence graph, never attachment memory.
    // The fresh ordinary insertion already persisted the real empty arrays.
    if (!evaluation)
      storage.updateMessage(messageId, {
        context: JSON.stringify({
          ...JSON.parse(storage.message(messageId)?.context ?? '{}'),
          attachmentSourceIds: evidenceIds,
          projectPrivateSourceIds: projectPrivateIds
        })
      })
    session.suppressAttachmentMemory = hasAttachmentHistory(conversationId)
    session.memoryBlocked = memoryBlocked(conversationId)
    evidenceAssessment = assess(kbHits)
    const initialCoverage = coverage(kbHits, evidenceAssessment)
    const explicitAtStart = special
      ? []
      : filterCloudHits(
          sourcePlan.sourceIds.length ? sourcePlan.hits : contextSourceEvidence(input.context, session.readSession!),
          conversationId
        )
    // 用户正指着的证据在最前，不能先参与主动检索配额再于组装阶段去重。
    kbHits = kbHits.filter((hit) => !explicitAtStart.some((item) => sameSelectedEvidence(item, hit)))
    let webHits: SearchHit[] = []
    const filterCurrentWebHits = (hits: SearchHit[]): SearchHit[] =>
      filterCloudHits(hits, conversationId, new Set(session.web.pageGuards?.keys())).filter((hit) => {
        try {
          // 未完成回答的快照可被清缓存删除；继续使用读取时捕获的目的网址检查当前权限。
          if (hit.parentType === 'web') session.web.pageGuards?.get(hit.parentId)?.()
          return true
        } catch {
          return false
        }
      })
    let searchFailed = false
    let preSearchAttempted = false
    const onMemory: MemoryScope['onEvidence'] = (graph, memory) => includeMemoryEvidence(session, graph, memory)
    const skillBody =
      input.skill && !special
        ? loadSkill(input.skill, zh, {
            projectId: memoryProjectId(conversationId),
            conversationId,
            onEvidence: onMemory,
            includePreferences: !session.incognito
          })
        : null
    if (!special) {
      const status = evaluation ? { webAvailable: false, academicEnabled: false } : retrievalStatus()
      session.web.gate = webGate({
        text: input.text,
        mode: effectiveMode,
        policy: webPolicyOf(currentRun()?.purpose),
        webAvailable: status.webAvailable,
        academicEnabled: status.academicEnabled,
        explicitContext: !!input.context?.targets.length || conv.kind === 'inline' || input.scope.type === 'items',
        coverage: initialCoverage,
        toolsReliable: capsFor(input.providerId, input.model).tools,
        cautious: getSettings().retrieval.cautious,
        now: evaluation?.referenceTime ?? Date.now()
      })
      session.web.cloudReadUrl = directReadIntent(input.text).cloudUrl
      session.web.onReadFailure = (url) =>
        pushStep({
          id: 'cloud-option-' + urlKey(url),
          tool: 'cloud_read_option',
          status: 'done',
          label: zh ? '可手动云端代读' : 'Manual cloud reading available',
          cloudRead: { url }
        })
      for (const value of input.text.match(/https?:\/\/[^\s<>"'`]+/gi) ?? []) {
        const key = urlKey(value.replace(/[，。！？；、）)\]}]+$/, ''))
        if (key) session.web.allowedUrls.add(key)
      }
    }

    // 历史只带原话（不重复带旧的上下文与片段，省 token）
    const historyCandidates = storage
      .listMessages(conversationId, { before: currentUser.createdAt, descending: true, limit: HISTORY_TURNS * 2 + 2 })
      .reverse()
      .filter((m) => m.id !== messageId && (m.role === 'user' || m.status === 'done') && (m.content || m.role === 'user'))
    const history = historyCandidates.filter((m) => {
        // SQLite enum annotations are not runtime validation. Preserve an
        // unsupported stored role locally; never forward it as an SDK role.
        if (m.role !== 'user' && m.role !== 'assistant') return false
        // Region shortcut questions may quote the OCR text. Those user turns
        // inherit the actual frame's ancestry just like their generated reply.
        if (m.role === 'user' && !messageContextNeedsEvidence(m.context)) return true
        return !!messageEvidenceDependencies(m.context, m.id, storage.connection) && attachmentHistoryReadable(m.context, conversationId)
      }),
      omittedHistoryCount = historyCandidates.length - history.length
    session.inheritedEvidenceDependencies = [
      ...history
        .filter((message) => message.role === 'assistant' || !!messageEvidenceDependencies(message.context, message.id, storage.connection))
        .map((message) => messageEvidenceDependencies(message.context, message.id, storage.connection)),
      ...(input.context?.page?.text && !input.context.page.owner ? [null] : [])
    ]
    for (const message of history) {
      const requiresEvidence = message.role === 'assistant' || messageContextNeedsEvidence(message.context),
        graph = requiresEvidence
          ? messageEvidenceDependencies(message.context, message.id, storage.connection)
          : mergeEvidenceDependencies(message.id, [])
      if (!graph) throw new Error('HISTORY_INPUT_UNAVAILABLE')
      session.contextInputs!.push({
        graph,
        assertCurrent() {
          const actual = storage.message(message.id)
          if (
            getSqlite() !== storage.connection ||
            !actual ||
            actual.conversationId !== message.conversationId ||
            actual.role !== message.role ||
            actual.status !== message.status ||
            actual.content !== message.content ||
            actual.context !== message.context ||
            actual.steps !== message.steps ||
            (requiresEvidence && !attachmentHistoryReadable(message.context, conversationId, storage.connection))
          )
            throw new Error(
              zh
                ? '较早的对话内容或来源记录已变更，本次回答已停止。请重试。'
                : 'Earlier conversation inputs or source records changed. This answer stopped; please try again.'
            )
        }
      })
    }
    if (evaluation && omittedHistoryCount) throw new Error('EVALUATION_QUESTION_DEPENDENCIES_CHANGED')
    if (omittedHistoryCount)
      storage.updateMessage(messageId, {
        context: JSON.stringify({
          ...JSON.parse(storage.message(messageId)?.context ?? '{}'),
          historyDependencyOmissions: { omittedMessages: omittedHistoryCount, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }
        })
      })
    // Every included assistant reply can influence the new answer. Keep its
    // existing root dependencies transitively, independently of final citations.
    const inheritedEvidence = {
      notes: history.filter((m) => m.role === 'assistant').flatMap((m) => messageEvidenceRootIds(m.context, 'attachmentNotes')),
      sources: history.filter((m) => m.role === 'assistant').flatMap((m) => messageEvidenceRootIds(m.context, 'attachmentSourceIds'))
    }
    const msgs: ModelMessage[] = history.map((m) => {
      let content = m.content
      if (m.role === 'user' && m.context) {
        try {
          const event = UiEventSchema.safeParse((JSON.parse(m.context) as { uiEvent?: unknown }).uiEvent)
          if (event.success) content = appendUiEvent(content, event.data)
        } catch {
          /* 旧消息的上下文不合格时保留原话 */
        }
      }
      // Generated output and source-bearing shortcut questions are reference
      // data in later turns. Keep their conversational role and full content,
      // while restoring run-local taint and neutralizing boundary escapes.
      if (m.role === 'assistant' || messageContextNeedsEvidence(m.context))
        content = asExternalData(m.role === 'assistant' ? 'assistant-history' : 'derived-user-history', content, {
          maxChars: content.length,
          overflow: 'reject'
        })
      return { role: m.role, content }
    })
    const historyGapInstruction = omittedHistoryCount
      ? tr(
          '部分较早的消息因来源授权失效或依赖记录不完整，已从本次 AI 上下文省略。不要猜测或复述这些缺失内容；如影响回答，应明确说明上下文缺口。',
          'Some earlier messages were omitted because source access ended or dependency records are unavailable. Do not infer or repeat those missing contents; explain the context gap if it affects the answer.'
        )
      : ''
    const previous = special ? null : history.filter((message) => message.role === 'assistant').at(-1)
    const previousCitations = previous?.citations ? (JSON.parse(previous.citations) as Citation[]) : []
    const doPreSearch = async (): Promise<void> => {
      preSearchAttempted = true
      const result = await runPreSearchForTurn(session, { kbHits, prevUserText: previousUserText, signal: ctrl.signal, pushStep })
      assertOutput()
      kbHits = result.kbHits
      webHits = result.webHits
      searchFailed = result.failed
    }
    if (session.web.gate.preRead) {
      const result = await runPreReadForTurn(session, directReadIntent(input.text).urls, { kbHits, signal: ctrl.signal, pushStep })
      assertOutput()
      kbHits = result.kbHits
      webHits = result.webHits
      searchFailed = result.failed
    } else if (session.web.gate.preSearch) await doPreSearch()
    // 最后一条（本轮）用户消息附上上下文、片段与技能
    const last = msgs.at(-1)
    if (last?.role === 'user' && coach)
      last.content = coachTurn(coach, input.text, zh, session.readSession!, (hits) => registerEvidenceHits(session, hits))
    let lastReadiness = ''
    let fullTextInstruction = ''
    let sourceReadStateData = ''
    let budgetMemory: string[] = []
    let adjacentCount = 0
    let turnExcerpts: { originalBlock: string; reduce(): string | null } | undefined
    let buildTurn: (rankedHits?: readonly SearchHit[], includeAdjacent?: boolean) => void = () => {}
    const coverageRounds: {
      step: number
      contextPlanId: string
      facets: typeof evidenceAssessment.facets
      sources: typeof evidenceAssessment.sources
    }[] = []
    const recordCoverage = (record: ContextPlanRecord): void => {
      if (special) return
      const included = citationLedgerOf(session).preparedHits(record)
      evidenceAssessment = assess(included)
      const round = {
        step: record.plan.step,
        contextPlanId: record.plan.id,
        facets: evidenceAssessment.facets,
        sources: evidenceAssessment.sources
      }
      const prior = coverageRounds.findIndex((item) => item.step === round.step)
      if (prior >= 0) coverageRounds[prior] = round
      else coverageRounds.push(round)
      writeCoverage({
        ...evidenceAssessment,
        inputBasis: 'prepared_context',
        stopReason: evidenceStopReason,
        supplement: {
          calls: supplementCalls,
          added: supplementAdded,
          maxCalls: 2,
          maxAddedHits: 8,
          maxDurationMs: 5000,
          deadline: 'cooperative'
        },
        rounds: coverageRounds
      })
    }
    if (!special)
      finalizeReadingState = () => {
        const visibleEvidence = new Set(filterCurrentWebHits(session.hits)),
          ledger = citationLedgerOf(session),
          accepted = ledger.acceptedHits().filter((hit) => visibleEvidence.has(hit)),
          assessment = assess(accepted),
          answer = cleanContent(content),
          linked = ledger.citations(answer, (hit) => visibleEvidence.has(hit)),
          readingInspection = inspectReadingEvidence(
            session.readSession!,
            ledger.acceptedSnapshots().filter((snapshot) => visibleEvidence.has(snapshot.hit)),
            retrievalOutcome
          )
        assessment.answerSupport = assessAnswerSupport(answer, session.hits, {
          knownNumbers: ledger
            .view()
            .entries.filter((entry) => !entry.retired)
            .map((entry) => entry.citationNo),
          suppliedNumbers: linked.map((citation) => citation.n)
        })
        if (answerModelCheck?.answerHash === payloadHash(answer)) assessment.answerSupport.modelCheck = answerModelCheck
        writeCoverage({
          ...readCoverage(),
          ...assessment,
          inputBasis: 'accepted_transport',
          readingInspection,
          stopReason: evidenceStopReason
        })
      }
    if (last?.role === 'user' && !special) {
      const vision = capsFor(input.providerId, input.model).vision
      // 模型看不到图像：先用本地识别模型读出框选区域的内容（文字、表格、插图描述）
      const regionText =
        input.images?.length && !vision ? await recognizeRegion(input.images[0], { guard: assertOutput, signal: ctrl.signal }) : null
      assertOutput()
      requireRecordingCloudAccess(privacyInput, conversationId)
      ctx = resolveContext(input.context, zh, conversationId, session.readSession)
      const imageNote =
        input.images?.length && !vision
          ? regionText
            ? zh
              ? `（用户框选了一块图像区域。当前模型看不到图像，下面是本地识别模型读出的区域内容，请据此回答：\n${regionText.slice(0, 6000)}\n）`
              : `(The user selected an image region. This model cannot see images; below is what the local recognition model read from the region. Answer from it:\n${regionText.slice(0, 6000)}\n)`
            : zh
              ? '（用户框选了一块图像区域，但当前模型看不到图像；请依据区域中的文字和上下文回答，并在开头提示用户：换用能看图的模型可以得到更准确的解释。）'
              : '(The user selected an image region, but this model cannot see images; answer from the region text and context, and mention that a vision model would do better.)'
          : ''
      const learner =
        evaluation || session.incognito || session.suppressAttachmentMemory
          ? null
          : learnerNote(query, zh, {
              conversationId,
              onEvidence: (graph, concept) => includeConceptEvidence(session, graph, concept)
            })
      budgetMemory = learner ? [learner] : []
      const attachmentImageText =
        !vision && attachmentTurn.images.length
          ? (await Promise.all(attachmentTurn.images.map((image) => recognizeRegion(image)))).filter(Boolean).join('\n')
          : ''
      assertOutput()
      const sendImages = [...(input.images ?? []), ...attachmentTurn.images].slice(0, 4)
      const namedLookupSource =
        !input.uiEvent &&
        uiMode !== 'rich' &&
        !sourcePlan.implicit &&
        sourcePlan.sourceIds.length === 1 &&
        selectedAnswerUiMode('normal', true, input.text) === 'off' &&
        /[《“「"]/.test(input.text)
          ? sourcePlan.sourceIds[0]
          : null
      const original = namedLookupSource ? await captureRecordOriginal(session.readSession!, namedLookupSource) : null
      buildTurn = (rankedHits = kbHits, includeAdjacent = true): void => {
        assertOutput()
        requireRecordingCloudAccess(privacyInput, conversationId)
        session.hits = []
        citationLedgerOf(session).beginBranch()
        ctx = resolveContext(input.context, zh, conversationId, session.readSession, (hits) =>
          numberHits(session, filterCloudHits(hits, conversationId), { compact: true })
        )
        sourcePlan = sourceEvidenceForTurn()
        budgetShortAttachments()
        const projectBudget = Math.max(
          0,
          sourceTextBudget(contextLength, fullCeiling) -
            attachmentTurn.full.reduce((n, f) => n + estimateTokens(f.text), 0) -
            selectedContextCost(sourcePlan.hits, zh)
        )
        projectTurn = special
          ? { section: '', full: [], items: [] }
          : prepareProjectTurn(conversationId, zh, contextLength, session.readSession!, projectBudget, includeSourceMetadata)
        fullTextInstruction = sourcePlan.focusedCell
          ? storedCellAnswerInstruction(zh, sourcePlan.focusedCell)
          : sourcePlan.sourceStates.length
            ? sourcePlan.full
              ? zh
                ? '以下是本轮所选版本的全部可用文字，请依据实际提供的单元回答并引用；原件中的图像、未识别或缺失内容依各来源覆盖状态说明。'
                : 'All available selected text is supplied below. Cite the supplied units; original images and missing content remain subject to source coverage.'
              : zh
                ? '按各来源已提供的正文回答并引用对应片段。'
                : 'Answer from the passages supplied for each source and cite the passages you use.'
            : ''
        const transcripts = new Set(sourcePlan.hits.filter((hit) => hit.sourceFormatFamily === 'media').map((hit) => hit.parentId))
        const promptSourceStates = sourcePlan.sourceStates.map(({ sourceId, mode, completeness, reasonCodes }) => ({
          sourceId,
          ...sourceDeliveryForModel(mode, completeness, reasonCodes),
          ...(transcripts.has(sourceId) ? TRANSCRIPT_EVIDENCE_VIEW : {})
        }))
        const readStates = promptSourceStates.length ? JSON.stringify({ sourceReadStates: promptSourceStates }) : ''
        sourceReadStateData = readStates
          ? asExternalData('source-read-states', readStates, { maxChars: readStates.length, overflow: 'reject' })
          : ''
        for (const state of promptSourceStates) includeSourceMetadata('source', state.sourceId, { sourceReadState: state })
        const sourceNote = [
          !sourcePlan.focusedCell && !sourcePlan.full && sourcePlan.sourceIds.length
            ? zh
              ? '下方片段来自本轮所选资料版本。需要时，用 source_read 在获准范围内补读。'
              : 'The passages below come from the selected source version. Use source_read within the authorized scope for more context when needed.'
            : '',
          transcripts.size
            ? zh
              ? '录音和视频的文字证据来自所选转写。请以转写及其时间引用为依据，原音未直接送达时，只能确认本轮依据了转写。若要声称还有其他片段，须有时间清单或原件时长支持。'
              : 'Text evidence for audio and video comes from the selected transcript. Use the transcript and its time citations, and distinguish transcript-only access from a missing portion. Report additional segments only when a time inventory or original duration establishes them.'
            : ''
        ]
          .filter(Boolean)
          .join('\n')
        const explicit = filterCloudHits(
          sourcePlan.sourceIds.length ? sourcePlan.hits : contextSourceEvidence(input.context, session.readSession!),
          conversationId
        )
        const direct = [...explicit, ...projectTurn.full.filter((hit) => !explicit.some((item) => sameSelectedEvidence(item, hit)))]
        const notInFullAttachment = (hit: SearchHit) =>
          !attachmentTurn.full.some((file) => file.hits.some((item) => sameSelectedEvidence(item, hit)))
        const requiredHits = filterCloudHits(direct, conversationId).filter(notInFullAttachment)
        const explicitAndProject = [...explicit, ...projectTurn.full]
        const optionalHits = filterCloudHits(
          rankedHits.filter((hit) => !explicitAndProject.some((item) => sameSelectedEvidence(item, hit))),
          conversationId
        ).filter(notInFullAttachment)
        const currentHits = [...requiredHits, ...optionalHits]
        const adjacent =
          includeAdjacent && rankedHits.length && session.readSession
            ? filterCloudHits(
                expandSelectedContext(
                  session.readSession,
                  rankedHits,
                  [...session.hits, ...currentHits, ...attachmentTurn.full.flatMap((item) => item.hits)],
                  {
                    tokenBudget: Math.floor(contextLength * 0.05),
                    zh
                  }
                ),
                conversationId
              )
            : []
        adjacentCount = adjacent.length
        const suppliedHits = [...currentHits, ...adjacent]
        const numbered = suppliedHits.length ? registerEvidenceHits(session, suppliedHits) : []
        const label = suppliedHits.some(
          (hit) => session.attachmentSourceIds?.includes(hit.parentId) || projectPrivateIds.includes(hit.parentId)
        )
          ? 'attachment-excerpts'
          : 'knowledge-evidence'
        const render = (items: typeof numbered) => {
          if (!items.length) return null
          const text = renderNumberedHits(session, items, { compact: true, sourceOrder: true })
          return text ? asExternalData(label, text, { maxChars: text.length, overflow: 'reject' }) : null
        }
        const numberedAttachments: typeof numbered = []
        const attachmentFull = attachmentTurn.full
          .map((f) => {
            const registered = registerEvidenceHits(session, f.hits)
            numberedAttachments.push(...registered)
            return asExternalData('attachment:' + f.name, renderNumberedHits(session, registered, { compact: true }), {
              maxChars: 60000,
              overflow: 'reject'
            })
          })
          .join('\n\n')
        const terms = session.readSession?.queryPlan?.identifiers ?? []
        const matched = new Set(matchingTableCitations([...numbered, ...numberedAttachments], terms).map(({ citation }) => citation))
        const tableColumns = selectTableColumnContext(
          session.readSession!,
          numbered.slice(requiredHits.length, currentHits.length).filter(({ n }) => matched.has(`[${n}]`)),
          Math.floor(contextLength * 0.05),
          zh
        )
        const columnsByCitation = new Map<
          string,
          { address: string; value: string; relationship: string; label: (typeof numbered)[number] }[]
        >()
        for (const [n, columns] of tableColumns) {
          const labels = registerEvidenceHits(
            session,
            columns.map(({ label }) => label)
          )
          columnsByCitation.set(
            `[${n}]`,
            columns.map(({ address, value, relationship }, index) => ({
              address,
              value,
              relationship,
              label: labels[index]
            }))
          )
        }
        const renderExcerpts = (items: typeof numbered) => {
          const present = new Set([...items, ...numberedAttachments].map(({ n }) => n))
          const labels: typeof numbered = []
          let hasColumns = false
          const tableMatches = matchingTableCitations([...items, ...numberedAttachments], terms).map((row) => {
            const columns = columnsByCitation.get(row.citation)
            if (!columns?.length) return row
            hasColumns = true
            return {
              ...row,
              columns: columns.map(({ address, value, relationship, label }) => {
                if (!present.has(label.n)) {
                  labels.push(label)
                  present.add(label.n)
                }
                return { address, value, relationship, labelCitation: `[${label.n}]` }
              })
            }
          })
          const kb = render([...items, ...labels])
          const recordRows =
            namedLookupSource && !sourcePlan.implicit && sourcePlan.sourceIds.length === 1 && sourcePlan.sourceIds[0] === namedLookupSource
              ? verifiedNamedRecordRows(
                  input.text,
                  items.filter(({ hit }) => hit.parentType === 'source' && hit.parentId === namedLookupSource),
                  original
                )
              : []
          const rowData = recordRows.length && recordRows.length <= 160 ? JSON.stringify(recordAnswerCatalog(recordRows, 'numbered')) : ''
          preparedCatalog =
            rowData && Buffer.byteLength(rowData) <= 20000
              ? { block: asExternalData('named-record-rows', rowData, { maxChars: rowData.length, overflow: 'reject' }), rows: recordRows }
              : undefined
          const records = preparedCatalog
            ? [
                recoveringRecordAnswer
                  ? zh
                    ? '只返回 JSON 对象 {"rows":[整数,...]}。从下方目录选择直接回答各问的原句，填入每行的 number，每项一次。客户端会显示原文、各自标题和引文。相邻事项的主体和条件按各自原句判断。'
                    : 'Return a JSON object {"rows":[integer,...]}. Choose the number of each catalog row that directly answers a part of the question, once. The app displays the original words, headings and citations. Keep the subjects and conditions of separate tasks distinct.'
                  : zh
                    ? '下方各行按原文标题分组。若原句可以答全所问，请只返回一行 SOURCE_ROWS 后接 JSON 整数数组，填入直接回答各问的行号 number，每项一次。客户端按原有标题显示选中原句和引文。需要翻译、解释或这些行不足以回答时，请根据完整证据正常作答。'
                    : 'When original catalog rows answer all parts of the question, return one line beginning SOURCE_ROWS followed by a JSON array of their integer number fields, each once. Choose rows directly answering each part. The app displays their original headings, wording and citations. For translation, explanation or insufficient rows, answer normally from the full evidence.',
                preparedCatalog.block
              ].join('\n')
            : ''
          return [kb && excerptBlock(zh, kb), tableCitationBlock(zh, tableMatches, hasColumns), records].filter(Boolean).join('\n\n')
        }
        const excerpts = renderExcerpts(numbered)
        turnExcerpts = undefined
        if (excerpts && (optionalHits.length || adjacent.length)) {
          const retained = numbered.slice(0, currentHits.length)
          let hasAdjacent = adjacent.length > 0
          turnExcerpts = {
            originalBlock: excerpts + '\n\n',
            reduce() {
              if (hasAdjacent) hasAdjacent = false
              else {
                if (retained.length <= requiredHits.length) return null
                let weakest = requiredHits.length
                for (let i = weakest + 1; i < retained.length; i++) {
                  if (retained[i].hit.score <= retained[weakest].hit.score) weakest = i
                }
                retained.splice(weakest, 1)
              }
              const remaining = renderExcerpts(retained)
              return remaining ? remaining + '\n\n' : ''
            }
          }
        }
        const attachmentRecognized = attachmentImageText ? asExternalData('attachment-images', attachmentImageText) : ''
        const involved = [
          ...new Set([
            ...(input.scope.type === 'items' ? input.scope.sources : []),
            ...sourcePlan.sourceIds,
            ...(session.readSession!.queryPlan?.entities ?? []).flatMap((entity) =>
              entity.candidates.filter((root) => root.entityType === 'source').map((root) => root.entityId)
            ),
            ...(session.preferSource ? [session.preferSource] : []),
            ...(session.attachmentSourceIds ?? []),
            ...(session.projectSourceIds?.sources ?? [])
          ])
        ].filter((id) => contextRootInDomain(session.readSession!, 'source', id))
        const readinessItems = evaluation ? [] : readinessForSources(involved, conversationId)
        const snapshot = JSON.stringify(readinessItems)
        if (!evaluation && snapshot !== lastReadiness) {
          const oldContext = storage.message(messageId)?.context
          const metadata = oldContext ? (JSON.parse(oldContext) as Record<string, unknown>) : {}
          storage.updateMessage(messageId, { context: JSON.stringify({ ...metadata, readiness: readinessItems }) })
          if (readinessItems.length || lastReadiness) emit('chat:readiness', { messageId, items: readinessItems })
          lastReadiness = snapshot
        }
        const readinessNote = readinessItems.length
          ? asExternalData(
              'source-readiness',
              [
                zh
                  ? '资料处理情况（回答时如实说明你没有读到的部分）：'
                  : 'Source processing status (be explicit about what you could not read):',
                ...readinessItems.map((item) =>
                  zh
                    ? `- 《${item.title}》：${readinessDescription(item.readiness, zh)}`
                    : `- "${item.title}": ${readinessDescription(item.readiness, zh)}`
                )
              ].join('\n')
            )
          : ''
        for (const item of readinessItems) includeSourceMetadata('source', item.sourceId, { readiness: item })

        assertAttachmentTurn(conversationId, attachmentTurn.sourceIds)
        assertProjectSources()
        // 资料还在识别（扫描页、表格、图片）：回答可能不完整，要如实告诉用户（v0.7.6）
        const pending = evaluation
          ? []
          : recognizingSources(
              [
                ...suppliedHits.filter((h) => h.parentType === 'source').map((h) => h.parentId),
                'sourceId' in ctx ? ctx.sourceId : null
              ].filter((x): x is string => !!x && !readinessItems.some((item) => item.sourceId === x))
            )
        const pendingNote = pending.length
          ? zh
            ? `（注意：资料${pending.map((p) => `《${p.title}》`).join('、')}的扫描页、表格与图片仍在识别中（${pending.map((p) => `${Math.round(p.progress * 100)}%`).join('、')}），目前只能检索到其中已提取的文字。如果回答依据了这份资料，请在回答开头用一句话提醒用户：识别完成后表格、图片中的内容才会纳入。）`
            : `(Note: scanned pages, tables and figures in ${pending.map((p) => `"${p.title}"`).join(', ')} are still being recognized; only extracted text is searchable. If your answer relies on it, mention at the start that tables and figures are not included yet.)`
          : null
        for (const item of pending) includeSourceMetadata('source', item.id, { recognition: item })
        const currentWeb = filterCurrentWebHits(webHits)
        const past = session.web.gate.status === 'not-allowed' ? [] : previousWebHits(session, previousCitations, previous?.id)
        const material = currentWeb.length ? numberHits(session, currentWeb) : ''
        const previousText = past.length
          ? `${zh ? '上一轮回答里引用过的网页（编号已重新分配；这里只有当时引用的段落，需要页面里的其他内容时，用 read_url 重新读取该网址，focus 写要找什么）：' : 'Web pages cited in the previous answer (numbers reassigned; only the cited passages are here — to find other content on a page, call read_url on that URL again with a focus):'}\n${numberHits(session, past)}`
          : ''
        evidenceAssessment = assess(session.hits)
        if ((material || previousText) && currentRun()) currentRun()!.state.tainted = true
        const text = appendUiEvent(
          [
            attachmentFull,
            attachmentRecognized,
            turnMessage(
              zh,
              input.text || (zh ? '请帮助我处理本对话附件。' : 'Help me with these attachments.'),
              [queryPlanFeedback(session.readSession?.queryPlan, zh), ctx.text, sourceNote, readinessNote, learner, imageNote, pendingNote]
                .filter(Boolean)
                .join('\n\n'),
              excerpts,
              skillBody,
              {
                gate: session.web.gate,
                mode: effectiveMode,
                failed: searchFailed,
                material,
                previous: previousText
              }
            )
          ]
            .filter(Boolean)
            .join('\n\n'),
          input.uiEvent
        )
        if (sendImages.length && vision)
          msgs[msgs.length - 1] = {
            role: 'user',
            content: [{ type: 'text', text }, ...sendImages.map((image) => ({ type: 'image' as const, image }))]
          }
        else msgs[msgs.length - 1] = { role: 'user', content: text }
      }
    }

    let rankedForTurn: SearchHit[] = []
    let evidenceLimitedByContext = false
    const startTurnAssembly = () => {
      rankedForTurn = [...kbHits]
      evidenceLimitedByContext = false
      buildTurn(rankedForTurn)
    }
    const reduceTurnEvidence = (): boolean => {
      if (!adjacentCount) {
        if (!rankedForTurn.length) return false
        const weakest = rankedForTurn.reduce((lowest, hit, index) => (hit.score <= rankedForTurn[lowest].score ? index : lowest), 0)
        rankedForTurn.splice(weakest, 1)
      }
      evidenceLimitedByContext = true
      citationLedgerOf(session).discardUnsubmittedBranch()
      buildTurn(rankedForTurn, false)
      return true
    }
    let preparedTransport: PreparedModelEvidence | null = null
    let rejectedNativeCount: { readonly draft: ContextPlanRecord } | undefined
    const assertTransport = (): void => {
      if (!storage.outputAlive(messageId)) throw new Error('CHAT_LIFETIME_ENDED')
      ctrl.signal.throwIfAborted()
      evaluation?.assertCurrent()
      session.readSession?.assertCurrent()
      if (evaluation) {
        if (!session.readSession) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
        const permission = session.readSession.authorizeEvaluationGenerationQuery(
          {
            type: 'cloud',
            providerId: evaluation.modelBinding.target.providerId,
            endpointIdentity: evaluation.modelBinding.endpointIdentity
          },
          evaluation.lease
        )
        if (!permission.allowed) throw new Error(permission.reasonCode)
      }
      assertSessionContextCurrent(session)
      assertAttachmentTurn(conversationId, attachmentTurn.sourceIds)
      assertProjectSources()
      requireRecordingCloudAccess(privacyInput, conversationId)
      if (filterCurrentWebHits(session.hits).length !== session.hits.length)
        throw new Error(
          zh
            ? '本轮资料的 AI 权限已改变，已停止后续请求。'
            : 'AI access to material in this turn has changed; further requests were stopped.'
        )
    }
    const built = preparedModel.build({
      contextBudget: {
        prepared: () => preparedTransport?.record ?? null,
        guard: assertTransport,
        onCountCannotFit: (draft) => {
          rejectedNativeCount = { draft }
        },
        complete: (draft, count) => {
          if (!preparedTransport || preparedTransport.record !== draft) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
          const record = planner.completeProviderCount(draft, count)
          preparedTransport = { ...preparedTransport, record }
          recordCoverage(record)
          return record
        }
      },
      capture: {
        prepared: () => preparedTransport,
        guard: assertTransport,
        ...(evaluation ? { beforePhysicalSend: (send, body) => consumeEvaluationGenerationSend(evaluation.lease, send, body) } : {}),
        onAttempt: (attempt) => {
          citationLedgerOf(session).observe(attempt)
          traceOwner?.model(attempt)
          if (!storage.outputAlive(messageId) || !built.capture) return
          const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
          storage.updateMessage(messageId, {
            context: JSON.stringify({ ...metadata, modelTransport: { ...metadata.modelTransport, ...built.capture.summary() } })
          })
        }
      }
    })
    const budgetProvider = getProviderRow(input.providerId)
    if (evaluation && !isDeepStrictEqual(built.contextProfile, evaluation.modelBinding.profile))
      throw new Error('EVALUATION_CHAT_MODEL_CHANGED')
    const planner = createContextPlanner(
      built.contextProfile ??
        contextProfile({ kind: providerKind, baseUrl: budgetProvider.baseUrl, model: input.model, caps: initialCaps }),
      (record) => traceOwner?.context(record),
      evaluation?.modelBinding.id
    )
    let physicalAttempt = 0
    const prepareBudget = (input: ContextPlanInput, recordPreflight = true) =>
      built.contextProfile?.providerInputCount !== undefined
        ? planner.prepareForProviderCount(input)
        : planner.prepare(input, recordPreflight)
    const toolset = special
      ? null
      : await agentTools(
          session,
          { providerId: input.providerId, model: input.model },
          toolSignal,
          (id, patch, call) => {
            modelToolStarted = true
            // 确认可能早于流里的 tool-call 片段到达：没有这一步时先建出来
            const prev = steps.find((x) => x.id === id) ?? {
              id,
              tool: call.tool,
              status: 'running' as const,
              ...stepLabel(call.tool, call.input, zh)
            }
            pushStep({ ...prev, ...patch })
          },
          {
            preparing: () => {
              assertOutput()
              try {
                session.citationLedger?.retain([])
              } catch {
                const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
                storage.updateMessage(messageId, {
                  context: JSON.stringify({
                    ...metadata,
                    modelTransport: {
                      ...metadata.modelTransport,
                      citationLedger: {
                        schemaVersion: 'message-citation-retention-v1',
                        state: 'partial',
                        reasonCode: 'LEDGER_PERSISTENCE_FAILED'
                      },
                      evidenceRetention: { state: 'not_retained', reasonCode: 'EVIDENCE_RETENTION_FAILED' }
                    }
                  })
                })
              }
            },
            scheduled: (receipt, toolCallId) => {
              assertOutput()
              assertDigestHandoff(receipt)
              if (receipt.conversationId !== conversationId || handoffState.current) throw new Error('DIGEST_HANDOFF_OWNER_MISMATCH')
              handoffState.current = { receipt, toolCallId, completed: false }
            },
            completed: (name, toolCallId) => {
              if (name !== 'source_digest' || !handoffState.current || handoffState.current.toolCallId !== toolCallId) return
              assertOutput()
              assertDigestHandoff(handoffState.current.receipt)
              handoffState.current.completed = true
              // The committed handoff abandons this generation. Retire the
              // earlier sealed ledger without reviving corpus access.
              try {
                session.citationLedger?.retireRetainedBranch()
              } catch {
                const metadata = JSON.parse(storage.message(messageId)?.context ?? '{}')
                storage.updateMessage(messageId, {
                  context: JSON.stringify({
                    ...metadata,
                    modelTransport: {
                      ...metadata.modelTransport,
                      citationLedger: {
                        schemaVersion: 'message-citation-retention-v1',
                        state: 'partial',
                        reasonCode: 'LEDGER_RETIREMENT_FAILED'
                      },
                      evidenceRetention: { state: 'not_retained', reasonCode: 'EVIDENCE_RETENTION_FAILED' }
                    }
                  })
                })
              }
              handoffTraceReceipt = traceOwner?.finish('done', [])
              session.readSession?.release()
              // End this model/tool operation, while leaving the actual chat output
              // owner alive to report the committed background handoff.
              handoffAbort.abort(new Error('DIGEST_HANDOFF_COMPLETE'))
            }
          },
          evaluation
        )
    assertOutput()
    const toolSchemas = toolset
      ? await Promise.all(
          Object.entries(toolset).map(async ([name, tool]) => ({
            name,
            description: tool.description,
            parameters: await asSchema(tool.inputSchema).jsonSchema
          }))
        )
      : []
    const run = (allowTools: boolean) => {
      const withTools = allowTools && !sourcePlan.focusedCell
      if (!storage.outputAlive(messageId)) throw new Error('CHAT_LIFETIME_ENDED')
      ctrl.signal.throwIfAborted()
      session.readSession?.assertCurrent()
      const modePrompt = feynman
        ? feynmanPrompt(feynman, zh, session.incognito, {
            memory: { projectId: memoryProjectId(conversationId), conversationId, onEvidence: onMemory },
            concept: { conversationId, onEvidence: (graph, concept) => includeConceptEvidence(session, graph, concept) }
          })
        : coach
          ? coachPrompt(coach, zh, {
              projectId: memoryProjectId(conversationId),
              conversationId,
              onEvidence: onMemory,
              includePreferences: !session.incognito
            })
          : null
      const auxiliaryMemory =
        evaluation || special || session.incognito
          ? []
          : [
              {
                source: 'user-card',
                label: zh ? '用户卡片（关于这位用户，回答时自然地参考，不要复述）' : 'About the user (use naturally, do not recite)',
                text: cardFor(conversationId, zh, onMemory)
              },
              {
                source: 'active-goals',
                label: zh ? '用户正在进行的方向（回答时可以联系到它们）' : "The user's active learning goals (relate to them when useful)",
                text: activeGoalsText(zh, (capture) => {
                  ;(session.contextInputs ??= []).push(capture)
                })
              }
            ].flatMap(({ source, label, text }) =>
              text ? [`${label}:\n${asExternalData(source, text, { maxChars: text.length, overflow: 'reject' })}`] : []
            )
      const project = special ? null : conversationProject(conversationId),
        identity = project ? JSON.stringify({ name: project.name }) : '',
        projectData = identity ? asExternalData('project-identity', identity, { maxChars: identity.length, overflow: 'reject' }) : ''
      // Clone the current user turn once per attempt. Retries start from msgs,
      // so source/memory facts neither enter the native system role nor
      // accumulate across tool steps/retries. Keep image/file parts intact.
      const modelMessagesForTurn = (): ModelMessage[] => {
        const userIndex = msgs.findLastIndex((message) => message.role === 'user'),
          facts = [modePrompt?.data, projectData, projectTurn.section, attachmentTurn.section, sourceReadStateData, ...auxiliaryMemory]
            .filter(Boolean)
            .join('\n\n')
        if (facts && userIndex < 0) throw new Error('CHAT_USER_INPUT_REQUIRED')
        return facts
          ? msgs.map((message, index) =>
              index === userIndex && message.role === 'user'
                ? {
                    ...message,
                    content:
                      typeof message.content === 'string'
                        ? facts + '\n\n' + message.content
                        : [{ type: 'text', text: facts }, ...message.content]
                  }
                : message
            )
          : msgs
      }
      const system = modePrompt
        ? modePrompt.system
        : [
            systemPrompt(
              zh,
              session.tier,
              session.incognito,
              conversationId,
              selectedAnswerUiMode(uiMode, !sourcePlan.implicit && sourcePlan.sourceIds.length > 0, input.text),
              localUi,
              evaluation
            ),
            fullTextInstruction,
            retrievalOutcome ? retrievalFeedback(retrievalOutcome, zh) : ''
          ]
            .filter(Boolean)
            .join('\n\n')
      const planInput = (messages: ModelMessage[], step = 0): ContextPlanInput => ({
        system: [
          system,
          historyGapInstruction,
          evidenceLimitedByContext
            ? zh
              ? '模型窗口有限，部分自动检索片段未提供。请根据实际片段作答。'
              : 'Some retrieved excerpts were omitted to fit the model window. Answer from the excerpts provided.'
            : '',
          special
            ? ''
            : evidenceCoverageFeedback(
                evidenceAssessment,
                evidenceStopReason,
                zh,
                withTools && !!toolset && ['source_read', 'note_read'].some((name) => !!toolset[name])
              )
        ]
          .filter(Boolean)
          .join('\n\n'),
        messages,
        step,
        context: contextLength,
        contextSource: contextRetried ? 'error' : initialCaps.contextSource,
        manifestId: session.readSession?.durable?.context.manifestId ?? null,
        tools: withTools ? toolSchemas : [],
        memory: [...budgetMemory, ...auxiliaryMemory, ...(modePrompt?.memory ?? [])],
        evidence: citationLedgerOf(session).evidence(),
        facets: evidenceAssessment.facets.map((facet) => ({ facetId: facet.id, state: facet.state, reasonCode: facet.reasonCodes[0] })),
        built
      })
      const preparedInput = (messages: ModelMessage[], step = 0, probe = false): ContextPlanInput => {
        const input = { ...planInput(messages, step), facets: [] }
        const preview = probe ? planner.probe(input) : prepareBudget(input, false)
        evidenceAssessment = assess(special ? [] : citationLedgerOf(session).preparedHits(preview))
        return planInput(messages, step)
      }
      let modelMessages = modelMessagesForTurn()
      let fitted: { input: ContextPlanInput; budget: ContextPlanRecord['budget'] } | undefined
      if (!special && !built.contextProfile?.providerInputCount) {
        // The optional retrieval pool is the only input changed by the fit.
        while (rankedForTurn.length || adjacentCount) {
          const messages = attachNoteToolImages(modelMessages)
          try {
            const input = preparedInput(messages, 0, true)
            fitted = { input, budget: planner.probe(input).budget }
            break
          } catch (error) {
            if (!(error instanceof ModelBudgetError)) throw error
            if (error.code !== 'BUDGET_CANNOT_FIT') break
            if (!reduceTurnEvidence()) break
            modelMessages = modelMessagesForTurn()
          }
        }
      }
      let selected = fitted?.input ?? preparedInput(attachNoteToolImages(modelMessages))
      const budget = fitted?.budget ?? prepareBudget(selected, false).budget
      const excerpts = turnExcerpts
      const userContent = modelMessages.findLast((message) => message.role === 'user')?.content
      const excerptPart = Array.isArray(userContent)
        ? userContent.find((part) => part.type === 'text' && excerpts && part.text.includes(excerpts.originalBlock))
        : undefined
      const userText = typeof userContent === 'string' ? userContent : excerptPart?.type === 'text' ? excerptPart.text : undefined
      const excerptOffset = userText && excerpts ? userText.indexOf(excerpts.originalBlock) : -1
      let sdkTurnText = userText
      let selectedTurnText = userText
      const reduceStepExcerpts = () => {
        if (
          !userText ||
          !selectedTurnText ||
          !excerpts ||
          excerptOffset < 0 ||
          userText.lastIndexOf(excerpts.originalBlock) !== excerptOffset
        )
          return null
        const remainingBlock = excerpts.reduce()
        if (remainingBlock === null) return null
        const previous = selectedTurnText
        selectedTurnText = userText.slice(0, excerptOffset) + remainingBlock + userText.slice(excerptOffset + excerpts.originalBlock.length)
        evidenceLimitedByContext = true
        return { previous, next: selectedTurnText }
      }
      const bindTransport = (params: StreamStep['params']) => {
        assertTransport()
        const deepSeekEvaluation = !!evaluation && providerKind === 'deepseek'
        let answerInput: ContextPlanInput | undefined
        const answerContext = () =>
          (answerInput ??= {
            ...selected,
            system: evaluationAnswerSystem(zh, sourcePlan.focusedCell),
            messages: evaluationAnswerHistory(selected.messages),
            tools: []
          })
        // SDK retries can consume more than one reserved call in the same step.
        const finalCall =
          evaluation &&
          params.tools?.length &&
          params.toolChoice?.type !== 'none' &&
          isFinalEvaluationGenerationCall(
            evaluation.lease,
            built.contextProfile?.providerInputCount
              ? undefined
              : () => {
                  try {
                    const withTools = planner.probe(selected)
                    return { withTools, answer: deepSeekEvaluation ? planner.probe(answerContext()) : withTools }
                  } catch (error) {
                    if (!(error instanceof ModelBudgetError)) throw error
                    return null
                  }
                }
          )
        const answerOnly = deepSeekEvaluation && (finalCall || !params.tools?.length || params.toolChoice?.type === 'none')
        let prompt = params.prompt
        let input = selected
        if (answerOnly) {
          const [instructions, ...history] = prompt
          if (instructions?.role !== 'system' || instructions.content !== selected.system) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
          input = answerContext()
          prompt = [{ ...instructions, content: input.system }, ...evaluationAnswerHistory(history)]
        }
        // The planner may prune excerpts or a later step may use different rows.
        // Interpret local numbers only against the catalog present in this actual turn.
        const catalog = preparedCatalog
        const lastUser = prompt.findLast((message) => message.role === 'user')
        availableRecordRows =
          catalog && lastUser?.content.some((part) => part.type === 'text' && part.text.includes(catalog.block)) ? catalog.rows : []
        const record = prepareBudget({ ...input, attempt: physicalAttempt++ })
        preparedTransport = { record, evidence: selected.evidence ?? [], citationScopeId: special ? undefined : messageId }
        if (!record.pendingProviderInputCount) recordCoverage(record)
        return {
          ...params,
          ...(answerOnly
            ? { prompt, tools: undefined, toolChoice: undefined }
            : finalCall
              ? { toolChoice: { type: 'none' as const } }
              : {}),
          maxOutputTokens: record.budget.maxOutputTokens,
          providerOptions: { ...params.providerOptions, ...record.budget.providerOptions } as never
        }
      }
      const model =
        typeof built.model === 'string'
          ? built.model
          : wrapLanguageModel({
              model: built.model as never,
              middleware: {
                transformParams: async ({ params }) => bindTransport(params),
                wrapStream: async ({ doStream, model, params }) => {
                  let stream = doStream
                  let call = params
                  for (;;) {
                    try {
                      const result = await stream()
                      return evaluation && providerKind === 'deepseek' && !call.tools?.length
                        ? { ...result, stream: guardDeepSeekAnswer(result.stream, evaluation.lease) }
                        : result
                    } catch (error) {
                      // Only the native counter can issue this receipt, before
                      // generation. Retry the same SDK model step, so its
                      // recorded assistant/tool frames cannot execute again.
                      const rejection = rejectedNativeCount?.draft
                      if (!rejection || rejection !== preparedTransport?.record || !selected.step) throw error
                      rejectedNativeCount = undefined
                      assertTransport()
                      const reduction = reduceStepExcerpts()
                      if (!reduction) throw error
                      const prompt = replaceBudgetedUserText(call.prompt, reduction.previous, reduction.next)
                      const instructions = prompt[0]
                      if (instructions?.role !== 'system' || instructions.content !== selected.system)
                        throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
                      selected = preparedInput(
                        replaceBudgetedUserText([...selected.messages], reduction.previous, reduction.next),
                        selected.step
                      )
                      prompt[0] = { ...instructions, content: selected.system }
                      call = bindTransport({ ...call, prompt })
                      stream = () => model.doStream(call)
                    }
                  }
                }
              }
            })
      return streamText({
        model,
        system: selected.system,
        messages: modelMessages,
        // The SDK's default callback prints the original error, including
        // request/response values. fullStream still carries the original
        // failure for recovery and the local response; diagnostics keep only
        // the fixed event, alongside the real transport observations.
        onError: () => log.warn('[chat] model request failed', 'MODEL_REQUEST_FAILED'),
        prepareStep: ({ messages, stepNumber }) => {
          assertTransport()
          const step = stepNumber ?? 0
          let prepared = attachNoteToolImages(messages)
          if (step && sdkTurnText && selectedTurnText && sdkTurnText !== selectedTurnText)
            prepared = replaceBudgetedUserText(prepared, sdkTurnText, selectedTurnText)
          let fit: { input: ContextPlanInput; budget: ContextPlanRecord['budget'] } | undefined
          if (step && excerpts && !built.contextProfile?.providerInputCount) {
            for (;;) {
              try {
                const input = preparedInput(prepared, step, true)
                fit = { input, budget: planner.probe(input).budget }
                break
              } catch (error) {
                if (!(error instanceof ModelBudgetError)) throw error
                const reduction = error.code === 'BUDGET_CANNOT_FIT' ? reduceStepExcerpts() : null
                if (!reduction) break
                prepared = replaceBudgetedUserText(prepared, reduction.previous, reduction.next)
              }
            }
          }
          selected = fit?.input ?? preparedInput(prepared, step)
          const next = fit?.budget ?? prepareBudget(selected, false).budget
          sdkTurnText = selectedTurnText
          return {
            system: selected.system,
            messages: prepared,
            maxOutputTokens: next.maxOutputTokens,
            providerOptions: next.providerOptions as never,
            ...(withTools && step === MAX_STEPS - 1 ? { toolChoice: 'none' as const } : {})
          }
        },
        // 向用户提了选择题：本轮到此结束，等用户选
        ...(withTools && toolset ? { tools: toolset, stopWhen: [stepCountIs(MAX_STEPS), hasToolCall(ASK_USER)] } : {}),
        providerOptions: budget.providerOptions as never,
        maxOutputTokens: budget.maxOutputTokens,
        abortSignal: toolSignal
      })
    }
    startTurnAssembly()
    let result = run(true)
    let rejectedFinalTool = false
    let retried = false
    const usage: Usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedInputTokens: 0 }
    const addUsage = (u: LanguageModelUsage) => {
      usage.inputTokens += u.inputTokens ?? 0
      usage.outputTokens += u.outputTokens ?? 0
      usage.reasoningTokens += u.outputTokenDetails?.reasoningTokens ?? 0
      usage.cachedInputTokens += u.inputTokenDetails?.cacheReadTokens ?? 0
    }
    await withContextWindowRetry(
      async (limit, retry) => {
        if (retry) {
          contextLength = limit
          contextRetried = true
          // 首次全文计划只检索了笔记；窗口变小时必须补取同一范围的资料片段。
          const plan = sourceEvidenceForTurn()
          if (!special && !plan.focusedCell && !plan.full && plan.sourceIds.length) {
            retrievalOutcome = await session.retrieveAttachments!(query, {}, 8, { sourceIds: plan.sourceIds, includeNotes: true })
            kbHits = filterCloudHits(retrievalOutcome.hits, conversationId)
          }
          reasoning = ''
          startTurnAssembly()
          result = run(!retried && !recoveringRecordAnswer)
        }
        for (;;) {
          try {
            for await (const part of result.fullStream) {
              // Buffered SDK fragments can otherwise monopolize microtasks and
              // defer native finalizers, stop IPC and privacy changes. Recheck
              // every live guard after yielding, before exposing the next part.
              await yieldToMainLoop()
              if (!storage.outputAlive(messageId)) return
              ctrl.signal.throwIfAborted()
              if (handoffState.current?.completed) break
              if (evaluation && !session.readSession) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
              if (session.readSession) assertReadSessionStreamCurrent(session.readSession)
              assertContextInputs(true)
              if (part.type === 'text-delta') {
                if (recoveringRecordAnswer) {
                  recoveryText += part.text
                  continue
                }
                const visible = !content && (availableRecordRows.length || recordReply.pending) ? recordReply.push(part.text) : part.text
                if (visible) {
                  content += visible
                  emit('chat:delta', { messageId, conversationId, text: visible })
                }
              } else if (part.type === 'reasoning-delta') {
                reasoning += part.text
                emit('chat:delta', { messageId, conversationId, reasoning: part.text })
              } else if (part.type === 'tool-call') {
                recordReply.reset()
                modelToolStarted = true
                if (!steps.some((x) => x.id === part.toolCallId))
                  pushStep({
                    id: part.toolCallId,
                    tool: part.toolName,
                    status: 'running',
                    ...stepLabel(part.toolName, part.input, zh),
                    ...(part.toolName === ASK_USER ? { choices: choicesOf(part.input) } : {})
                  })
              } else if (part.type === 'tool-result') {
                modelToolStarted = true
                const prev = steps.find((x) => x.id === part.toolCallId)
                if (prev && prev.status !== 'denied') pushStep({ ...prev, status: 'done', ...createdLink(part.toolName, part.output) })
              } else if (part.type === 'tool-error') {
                const prev = steps.find((x) => x.id === part.toolCallId)
                const err = part.error instanceof Error ? part.error.message : String(part.error)
                if (prev) pushStep({ ...prev, status: 'error', detail: err.slice(0, 300) })
              } else if (part.type === 'finish-step') {
                // 多步之间补一个段落分隔，避免两步的文字粘在一起
                if (content && !content.endsWith('\n')) content += '\n\n'
              } else if (part.type === 'error') {
                // The SDK suppresses tools on the final answer-only step. Drain
                // its terminal events to retain the actual usage and earlier work.
                if (ToolChoiceViolationError.isInstance(part.error) && part.error.toolChoice.type === 'none') rejectedFinalTool = true
                else throw part.error
              }
              flush()
            }
            if (
              !recoveringRecordAnswer &&
              !content &&
              !modelToolStarted &&
              !handoffState.current?.completed &&
              malformedRecordSelection(recordReply.pending) &&
              (await result.finishReason) === 'stop'
            ) {
              // No user-visible answer or tool action has committed. Retry a syntax failure
              // once under the normal send guards. Never forward the rejected model text.
              assertOutput()
              ctrl.signal.throwIfAborted()
              session.readSession?.assertCurrent()
              addUsage(await result.totalUsage)
              recoveringRecordAnswer = true
              recordReply.reset()
              startTurnAssembly()
              result = run(false)
              continue
            }
            break
          } catch (e) {
            // 少数模型 / 接口不支持工具调用：去掉工具重试一次
            if (handoffState.current?.completed && !ctrl.signal.aborted) break
            // A native count can reject the first assembled input before any
            // generation send. Rebuild only the optional excerpts, and count
            // the changed native input again under the same authority.
            const nativeRejection = rejectedNativeCount?.draft
            rejectedNativeCount = undefined
            if (
              nativeRejection &&
              nativeRejection === preparedTransport?.record &&
              nativeRejection.plan.step === 0 &&
              !content &&
              !recordReply.pending &&
              !recoveryText &&
              !reasoning &&
              !modelToolStarted &&
              !ctrl.signal.aborted &&
              reduceTurnEvidence()
            ) {
              preparedTransport = null
              result = run(!retried && !recoveringRecordAnswer)
              continue
            }
            const msg = e instanceof Error ? e.message : String(e)
            if (
              !retried &&
              !recoveringRecordAnswer &&
              !content &&
              !recordReply.pending &&
              !modelToolStarted &&
              !ctrl.signal.aborted &&
              !(e instanceof McpInputChangedError) &&
              !contextLimitFromError(e) &&
              /tool|function/i.test(msg)
            ) {
              log.warn('[chat] tools unsupported, retrying without tools:', 'TOOLS_UNSUPPORTED')
              retried = true
              const gate = session.web.gate
              if (
                gate.status === 'available' &&
                !gate.preRead &&
                !preSearchAttempted &&
                !getSettings().retrieval.cautious &&
                (gate.explicitAsk || gate.timeSensitive || gate.coverage === 'none')
              ) {
                await doPreSearch()
              }
              // 每次重试都重查当前隐私，包含已做过主动搜索和上一轮网页引用的情况。
              startTurnAssembly()
              result = run(false)
              continue
            }
            throw e
          }
        }
      },
      {
        context: initialCaps.context,
        learn: (limit) => learnContextLimit(input.providerId, input.model, limit),
        canRetry: () => !content && !recordReply.pending && !recoveryText && !reasoning && !modelToolStarted && !ctrl.signal.aborted
      }
    )
    if (handoffState.current?.completed) {
      assertOutput()
      ctrl.signal.throwIfAborted()
      assertDigestHandoff(handoffState.current.receipt)
      content = handoffState.current.receipt.message(zh)
      reasoning = ''
      citations = []
      session.hits = []
      steps.splice(0, steps.length, {
        id: handoffState.current.toolCallId,
        tool: 'source_digest',
        status: 'done',
        label: zh ? '后台整理' : 'Background digest'
      })
      // Preserve only structural source provenance, not the old answer/context body.
      const transportMetadata = JSON.parse(storage.message(messageId)?.context ?? '{}').modelTransport
      storage.updateMessage(messageId, {
        context: JSON.stringify({
          attachmentSourceIds: [handoffState.current.receipt.sourceId],
          ...(transportMetadata
            ? {
                modelTransport: {
                  ...(transportMetadata.citationLedger ? { citationLedger: transportMetadata.citationLedger } : {}),
                  ...(transportMetadata.evidenceRetention ? { evidenceRetention: transportMetadata.evidenceRetention } : {})
                }
              }
            : {})
        })
      })
      let handoffUsage: ChatMessage['usage'] = null
      try {
        const u = await result.totalUsage
        const actual = {
          inputTokens: u.inputTokens ?? 0,
          outputTokens: u.outputTokens ?? 0,
          reasoningTokens: u.outputTokenDetails?.reasoningTokens ?? 0,
          cachedInputTokens: u.inputTokenDetails?.cacheReadTokens ?? 0
        }
        if (typeof u.inputTokens === 'number' && typeof u.outputTokens === 'number')
          handoffUsage = { ...actual, cost: costOf(input.providerId, input.model, actual).cost, durationMs: Date.now() - t0 }
      } catch {
        /* Aborted transports may not report usage; unknown is not zero. */
      }
      assertOutput()
      ctrl.signal.throwIfAborted()
      assertDigestHandoff(handoffState.current.receipt)
      finish('done', null, handoffUsage)
      return
    }
    session.readSession?.assertCurrent()
    const visibleEvidence = new Set(filterCurrentWebHits(session.hits))
    const citationLedger = citationLedgerOf(session)
    const completionReason = rejectedFinalTool ? 'tool-calls' : await result.finishReason
    let selectionProblem: { reason: string; count: number } | null = null
    const bufferedRecordText = recoveringRecordAnswer ? recoveryText : recordReply.pending
    if (bufferedRecordText && completionReason === 'stop') {
      assertOutput()
      session.readSession?.assertCurrent()
      const selected = /^SOURCE_ROWS\b/u.test(bufferedRecordText.trimStart())
      const delivered = new Map(
        citationLedger
          .acceptedCitationSnapshots()
          .filter(({ snapshot }) => visibleEvidence.has(snapshot.hit) && snapshot.sourceState === 'selected')
          .map(({ citationNo, snapshot }) => [citationNo, snapshot.transportText])
      )
      const parsed = selected
        ? verifyRecordSelection(bufferedRecordText, availableRecordRows, delivered)
        : recoveringRecordAnswer
          ? recoverRecordAnswer(bufferedRecordText, availableRecordRows, delivered)
          : { ok: true as const, text: bufferedRecordText }
      if (parsed.ok) {
        content += parsed.text
        emit('chat:delta', { messageId, conversationId, text: parsed.text })
      } else selectionProblem = parsed
    }
    content = cleanContent(content)
    citations = citationLedger.citations(content, (hit) => visibleEvidence.has(hit))
    // 服务商实际使用的模型（可能与请求的名称不同，例如旧名被路由到新模型）
    const served = (await result.response).modelId
    if (!session.incognito && served && served !== input.model) log.info('[chat] requested', input.model, 'served by', served)
    addUsage(await result.totalUsage)
    if (!storage.outputAlive(messageId)) return
    ctrl.signal.throwIfAborted()
    session.readSession?.assertCurrent()
    const finalContext = storage.message(messageId)?.context
    if (evaluation) {
      if (!session.readSession) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
      const liveContext = JSON.parse(storage.message(messageId)?.context ?? '{}')
      commitEvaluationChatEvidence(session.readSession, evaluation.lease, {
        graph: sessionEvidenceDependencies(session),
        attachmentNotes: [],
        attachmentSourceIds: []
      })
      const written = storage.connection.prepare('SELECT context FROM messages WHERE id=?').get(messageId) as { context: string }
      // finishOutput flushes its real volatile context. Install the exact
      // committed provenance there, preserving only the two diagnostic fields
      // excluded by the existing policy trigger. It must never restore the
      // earlier graph-free context over the concrete owner's SQL commit.
      storage.updateMessage(messageId, {
        context: JSON.stringify({
          ...JSON.parse(written.context),
          ...(liveContext.modelTransport ? { modelTransport: liveContext.modelTransport } : {}),
          ...(liveContext.knowledgeTrace ? { knowledgeTrace: liveContext.knowledgeTrace } : {})
        })
      })
    } else
      storage.updateMessage(messageId, {
        context: JSON.stringify({
          ...(finalContext ? (JSON.parse(finalContext) as Record<string, unknown>) : {}),
          evidenceDependencies: sessionEvidenceDependencies(session),
          // A reply can depend on a note even when it has no displayed citation.
          // Preserve that dependency through the existing history authorization gate.
          attachmentNotes: [
            ...new Set([
              ...messageEvidenceRootIds(finalContext ?? null, 'attachmentNotes'),
              ...inheritedEvidence.notes,
              ...session.hits.filter((h) => h.parentType === 'note').map((h) => h.parentId)
            ])
          ],
          attachmentSourceIds: [
            ...new Set([
              ...inheritedEvidence.sources,
              ...evidenceIds,
              ...session.hits.filter((h) => h.parentType === 'source').map((h) => h.parentId)
            ])
          ]
        })
      })
    // Exhausting the SDK stream also happens at the tool-step/output limit.
    // Only a final answer or a successfully displayed choice completes the turn.
    const interactive = steps.some(
      (step) =>
        step.tool === ASK_USER && step.status === 'done' && !!step.choices?.question.trim() && (step.choices?.options.length ?? 0) >= 2
    )
    let completionError: string | null = null
    switch (completionReason) {
      case 'stop':
        if (selectionProblem) {
          const detail = ' (' + selectionProblem.reason + ', ' + selectionProblem.count + ')'
          completionError =
            (zh
              ? 'CHAT_SOURCE_ROW_UNVERIFIED: 无法将模型选取的行与本轮送达原文核对，请重试。'
              : 'CHAT_SOURCE_ROW_UNVERIFIED: The selected lines could not be verified against the delivered source. Please retry.') + detail
        } else if (!content.trim() && !interactive)
          completionError = zh
            ? 'CHAT_EMPTY_RESPONSE: 模型未返回可显示的回答。请重试或换用其他模型。'
            : 'CHAT_EMPTY_RESPONSE: The model returned no displayable answer. Retry or choose another model.'
        break
      case 'tool-calls':
        if (rejectedFinalTool || !interactive)
          completionError = zh
            ? 'CHAT_NO_FINAL_ANSWER: 工具处理已停止，但未生成最终回答。请缩小资料范围或另发问题；已执行的操作会保留，不会自动重放。'
            : 'CHAT_NO_FINAL_ANSWER: Tool processing stopped without a final answer. Narrow the source scope or send another question. Completed operations are retained and will not be replayed automatically.'
        break
      case 'length':
        completionError = zh
          ? 'CHAT_OUTPUT_LIMIT: 模型达到输出上限，回答未完成。已保留部分正文，请缩小问题范围或调整模型输出设置。'
          : 'CHAT_OUTPUT_LIMIT: The model reached its output limit before completing the answer. Partial output is retained; narrow the question or adjust the model output settings.'
        break
      case 'content-filter':
        completionError = zh
          ? 'CHAT_CONTENT_FILTERED: 服务商的内容过滤中断了回答。已保留部分正文，请调整问题后重试。'
          : 'CHAT_CONTENT_FILTERED: The provider interrupted the answer with a content filter. Partial output is retained; revise the question and retry.'
        break
      default:
        completionError = zh
          ? 'CHAT_COMPLETION_UNKNOWN: 服务商未确认回答正常结束。已保留现有内容，请检查后重试或换用其他模型。'
          : 'CHAT_COMPLETION_UNKNOWN: The provider did not confirm normal completion. Existing output is retained; review it and retry or choose another model.'
    }
    const supportGuard = completionError || interactive || !session.readSession ? null : optionalKnowledgeModelGuard('modelAnswerSupport')
    if (supportGuard) {
      const accepted = citationLedger.acceptedCitationSnapshots()
      const hits = accepted.map(({ snapshot }) => snapshot.hit)
      answerModelCheck = await reviewAnswerSupport({
        answer: content,
        excerpts: accepted.map(({ citationNo, snapshot }) => ({ citationNo, text: snapshot.transportText })),
        providerId: input.providerId,
        model: input.model,
        signal: ctrl.signal,
        guard: () => {
          supportGuard()
          session.readSession!.assertCurrent()
          assertSessionContextCurrent(session)
          assertProjectSources()
          if (filterCurrentWebHits(hits).length !== hits.length) throw new Error('ANSWER_SUPPORT_EVIDENCE_REVOKED')
        }
      })
      assertOutput()
    }
    if (evaluation && completionError) bindEvaluationCompletionError(evaluation.lease, completionError)
    finish(completionError ? 'error' : 'done', completionError, {
      ...usage,
      cost: costOf(input.providerId, input.model, usage).cost,
      durationMs: Date.now() - t0
    })
    if (completionError) return
    markAttachmentTurnSent(conversationId, attachmentTurn.sentIds)
    if (!evaluation && !session.incognito && !session.memoryBlocked) scheduleExtract(conversationId)
    if (!evaluation && !session.incognito && Date.now() - t0 > 20_000) notifyDone(conversationId, conv.title, zh)
  } catch (e) {
    if (!storage.outputAlive(messageId)) return
    if (evaluation && evaluationChatTimedOut(evaluation.lease)) return finish('error', 'EVALUATION_DURATION_EXCEEDED', null)
    if (ctrl.signal.aborted) return finish('stopped', null, null)
    const evaluationFailure = evaluation ? evaluationChatFailureCode(evaluation.lease) : null
    if (evaluationFailure) {
      const message =
        evaluationFailure === EVALUATION_ANSWER_PROTOCOL_ERROR
          ? `${evaluationFailure}: ${zh ? '模型返回工具指令，回答未完成。请缩小范围后重试。' : 'The model returned a tool command and left the answer unfinished. Narrow the scope and retry.'}`
          : evaluationFailure
      return finish('error', message, null)
    }
    const msg =
      e instanceof ModelBudgetError
        ? e.code === 'BUDGET_UNVERIFIABLE'
          ? `${e.code}: ${zh ? '无法验证当前模型的容量或输入开销，已在发送前停止。请使用具有可验证预算的模型，或先缩小/转换未知输入。' : 'The model capacity or input cost cannot be verified. Stopped before sending; use a model with a verifiable budget or narrow/convert unknown inputs.'}`
          : `${e.code}: ${zh ? '本轮完整输入无法放入模型窗口，已停止后续发送。请缩小资料范围或另开对话；已执行的工具不会重放。' : 'The complete turn cannot fit the context window. Narrow the source scope or start a new conversation. Executed tools will not be replayed.'}`
        : e instanceof Error
          ? e.message
          : String(e)
    log.error('[chat] generate failed', 'CHAT_GENERATION_FAILED')
    finish('error', msg, null)
  } finally {
    evaluation?.signal.removeEventListener('abort', abortEvaluation)
    traceOwner?.abandon()
    session.citationLedger?.close()
    session.hits = []
    session.readSession?.release()
    stopAttachmentGuard()
    stopProjectGuard()
    running.delete(messageId)
    endOutput()
  }
}

export function stop(messageId: string): void {
  const active = running.get(messageId)
  if (!active) return
  const seal = active.beforeAbort
  active.beforeAbort = undefined
  try {
    if (!active.controller.signal.aborted) seal?.()
  } catch {
    /* Stopping never depends on best-effort history retention. */
  } finally {
    active.controller.abort()
  }
}

/** 退出前中止所有生成 */
export function stopAll(): void {
  for (const id of running.keys()) stop(id)
}
