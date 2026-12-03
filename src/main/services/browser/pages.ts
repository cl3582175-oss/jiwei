import { attachmentHistoryReadable, canReadSource } from '../attachmentsAccess'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { conversationAttachmentIds, protectProposalAttachments, protectProposalEvidence } from '../attachmentDerived'
import { chatStorage } from '../ai/chatStorage'
import { extname } from 'path'
import { and, eq, isNull } from 'drizzle-orm'
import log from 'electron-log/main'
import { z } from 'zod'
import { getDb, getSqlite } from '../../db'
import { sources } from '../../db/schema'
import { emit } from '../../events'
import { canonicalUrl } from '../../lib/browserPolicy'
import { importPaths, saveWebPage } from '../sources'
import { listAnnotations } from '../annotations'
import { similarTo } from '../ai/retrieve'
import { capturePageSimilarity } from '../ai/similarityInput'
import { structured, quickModel } from '../ai/structured'
import { createProposal } from '../proposals'
import { createNote, getNote } from '../notes'
import { markdownToNodes } from '../../lib/markdown'
import { sourceHref } from '../saveAnswer'
import { getSettings } from '../settings'
import * as m from './manager'
import { currentRepresentationVault } from '../ai/requestReader'
import {
  captureRootMetadataDependencies,
  captureWebMetadataDependencies,
  historyEvidenceDependenciesReadable,
  messageEvidenceDependencies,
  mergeEvidenceDependencies,
  assertDependencyWebInputs
} from '../ai/evidenceDependencies'
import { payloadHash } from '../../db/derivedPayloads'
import { sourceEvidenceDependencyGraphs } from '../sourceEvidence'
import type { EvidenceDependencyGraph } from '@shared/ragCore'

// 内置浏览器的页面能力（v0.6.0）：存为资料、相关笔记旁注、读取网页（AI 只读工具）、下载导入、离开时的回顾。

const zh = (): boolean => getSettings().language.startsWith('zh')

function browserMetadataGraph(opened: ReturnType<typeof currentRepresentationVault>, artifactRef: string, url: string, metadata: unknown) {
  let protocol = ''
  try {
    protocol = new URL(url).protocol
  } catch {
    /* Opaque locations cannot acquire public web provenance. */
  }
  return /^https?:$/.test(protocol) ? captureWebMetadataDependencies(opened, artifactRef, url, metadata) : null
}

/** Main-owned tab labels are captured metadata, not source quotations or read
 * grants. Retain the selected page owner while later reuse checks its URL policy. */
export function captureBrowserTabMetadata() {
  const opened = currentRepresentationVault(),
    selected = m
      .browserState()
      .tabs.filter((tab) => !tab.sensitive && !tab.incognito)
      .map((tab) => {
        const owner = m.getTab(tab.id)
        if (!owner) throw new Error('BROWSER_METADATA_INPUT_UNAVAILABLE')
        return { owner, value: Object.freeze({ id: tab.id, scope: tab.scope, title: tab.title, url: tab.url }) }
      }),
    artifactRef = uuidv7(),
    graph = mergeEvidenceDependencies(
      artifactRef,
      selected.map(({ value }) => browserMetadataGraph(opened, artifactRef, value.url, value))
    ),
    assertCurrent = () => {
      if (!opened.connection.open || getSqlite() !== opened.connection) throw new Error('BROWSER_METADATA_INPUT_UNAVAILABLE')
      const current = new Map(m.browserState().tabs.map((tab) => [tab.id, tab]))
      for (const { owner, value } of selected) {
        const tab = current.get(value.id)
        if (m.getTab(value.id) !== owner || !tab || tab.scope !== value.scope || tab.url !== value.url || tab.sensitive || tab.incognito)
          throw new Error('BROWSER_METADATA_INPUT_UNAVAILABLE')
      }
      assertDependencyWebInputs(opened.connection, graph)
    }
  assertCurrent()
  return { tabs: Object.freeze(selected.map(({ value }) => value)), graph, assertCurrent }
}

/* ——— 存为资料 ——— */

/** 把标签页中的网页存为资料（已存过则复用）；敏感页面与无痕标签不存 */
const saving = new Map<string, Promise<string>>()
export async function saveTab(tabId?: string | null): Promise<string> {
  const t = m.getTab(tabId)
  if (!t) throw new Error('没有打开的网页')
  const key = `${t.id}:${t.scope}`
  const pending = saving.get(key)
  if (pending) return pending
  const work = saveCurrentTab(t.id)
  saving.set(key, work)
  try {
    return await work
  } finally {
    if (saving.get(key) === work) saving.delete(key)
  }
}

async function saveCurrentTab(tabId: string): Promise<string> {
  const t = m.getTab(tabId)
  if (!t) throw new Error('没有打开的网页')
  if (m.isSensitive(t.id)) throw new Error(zh() ? '这个网页设为不发送给 AI，不能存为资料' : 'AI is off on this page')
  if (t.incognito) throw new Error(zh() ? '无痕标签中的网页不会存为资料' : 'Incognito pages are not saved')
  const url = t.view.webContents.getURL()
  if (!/^https?:/i.test(url)) throw new Error(zh() ? '这个页面不能存为资料' : 'This page cannot be saved')
  const scope = t.scope
  const valid = (): boolean =>
    m.getTab(t.id) === t &&
    t.scope === scope &&
    !t.incognito &&
    !m.isSensitive(t.id) &&
    canonicalUrl(t.view.webContents.getURL()) === canonicalUrl(url)
  if (t.sourceId) {
    const existing = getDb().select().from(sources).where(eq(sources.id, t.sourceId)).get()
    if (existing && !existing.deletedAt && !existing.aiExcluded && existing.url === canonicalUrl(url)) return existing.id
  }
  const html = await m.inPage<string>(
    t.id,
    `(() => { const copy=document.documentElement.cloneNode(true); copy.querySelectorAll('[data-jiwei-ui]').forEach(n=>n.remove()); return copy.outerHTML; })()`
  )
  if (!valid()) throw new Error('Page changed')
  const src = await saveWebPage({ url: canonicalUrl(url), title: t.view.webContents.getTitle(), html }, valid)
  if (!valid()) throw new Error('Page changed')
  m.markInteraction(t.id, src.id)
  pushAnnotations(t.id)
  return src.id
}

/** 已存为资料的网页：把它的批注发给内容脚本绘制高亮 */
export function pushAnnotations(tabId: string): void {
  const t = m.getTab(tabId)
  if (!t || t.incognito || m.isSensitive(tabId)) return
  let sourceId = t.sourceId
  if (!sourceId) {
    const url = canonicalUrl(t.view.webContents.getURL())
    sourceId =
      getDb()
        .select({ id: sources.id })
        .from(sources)
        .where(and(eq(sources.url, url), eq(sources.kind, 'web'), isNull(sources.deletedAt)))
        .get()?.id ?? null
    if (sourceId) t.sourceId = sourceId
  }
  const list = sourceId ? listAnnotations('source', sourceId) : []
  m.toPage(tabId, 'jw-page:annotations', {
    items: list.map((a) => ({
      id: a.id,
      quote: a.selector.quote ?? '',
      prefix: a.selector.prefix ?? '',
      suffix: a.selector.suffix ?? '',
      color: a.color ?? 'yellow',
      question: a.motivation === 'questioning',
      note: !!a.body?.trim()
    }))
  })
}

/** 批注变化时，更新正在显示这份资料的标签页 */
export function onAnnotationsChanged(targetType: string, targetId: string): void {
  if (targetType !== 'source') return
  for (const tab of m.browserState().tabs) if (tab.sourceId === targetId) pushAnnotations(tab.id)
}

/* ——— 读取网页（AI 只读工具） ——— */

const READ_PAGE = `(() => {
  const root = document.querySelector('article, main, [role=main]') || document.body
  const excluded = '[data-jiwei-ui],script,style,noscript,template,[hidden],[aria-hidden="true"]'
  const readingOriginal = element => element.matches('p,li,blockquote,h1,h2,h3,h4,h5,h6,td,figcaption') && element.nextElementSibling?.matches('jiwei-reading[data-jiwei-ui][data-mode="translation"]')
  const styles = new WeakMap(), hidden = new WeakMap()
  const style = element => { if(!styles.has(element))styles.set(element,getComputedStyle(element)); return styles.get(element); }
  const unrendered = element => {
    if(!element)return false
    if(!hidden.has(element))hidden.set(element,element.matches(excluded) || (style(element).display==='none' && !readingOriginal(element)) || unrendered(element.parentElement))
    return hidden.get(element)
  }
  const blocks = new Set(['block','flow-root','flex','grid','list-item','table','table-row','table-caption'])
  const cleanText = (node, range) => {
    if(range && !range.intersectsNode(node))return ''
    if(node.nodeType===Node.TEXT_NODE) {
      const parent=node.parentElement
      if(parent && (unrendered(parent) || ['hidden','collapse'].includes(style(parent).visibility)))return ''
      return node.data.slice(range?.startContainer===node?range.startOffset:0,range?.endContainer===node?range.endOffset:node.length)
    }
    if(node.nodeType===Node.ELEMENT_NODE && unrendered(node))return ''
    if(node.nodeName==='BR')return '\\n'
    const text=[...node.childNodes].map(child=>cleanText(child,range)).join('')
    const display=node.nodeType===Node.ELEMENT_NODE?(readingOriginal(node)?node.nodeName==='TD'?'table-cell':'block':style(node).display):''
    return blocks.has(display)?'\\n'+text+'\\n':display==='table-cell'?text+'\\t':text
  }
  const text = (root ? cleanText(root) : '').replace(/\\n{3,}/g, '\\n\\n').trim()
  const selection=getSelection(); const range=selection?.rangeCount?selection.getRangeAt(0):null
  const selected=range?cleanText(range.commonAncestorContainer,range).replace(/\\n{3,}/g, '\\n\\n').trim():''
  return { url: location.href, title: document.title, text, selection:selected }
})()`

export interface PageText {
  url: string
  title: string
  text: string
  selection: string
}

export interface PageTextRange extends PageText {
  tabId: string
  snapshotId: string
  range: { charOffset: number; charEnd: number; totalChars: number; nextCharOffset: number | null }
}

export interface BrowserReadInput {
  graph: EvidenceDependencyGraph
  assertCurrent(): void
}
function browserReadInput(
  owner: NonNullable<ReturnType<typeof m.getTab>>,
  scope: string,
  url: string,
  metadata: unknown
): BrowserReadInput {
  const opened = currentRepresentationVault(),
    artifactRef = uuidv7(),
    // Public URL policy is known; opaque DOM body/link authorship remains
    // unknown. Do not turn an observation into a certified SourceIR quotation.
    graph = mergeEvidenceDependencies(artifactRef, [browserMetadataGraph(opened, artifactRef, url, metadata), null]),
    assertCurrent = () => {
      if (
        !opened.connection.open ||
        getSqlite() !== opened.connection ||
        m.getTab(owner.id) !== owner ||
        owner.scope !== scope ||
        owner.incognito ||
        m.isSensitive(owner.id) ||
        canonicalUrl(owner.view.webContents.getURL()) !== url
      )
        throw new Error('BROWSER_READ_INPUT_UNAVAILABLE')
      assertDependencyWebInputs(opened.connection, graph)
    }
  assertCurrent()
  return { graph, assertCurrent }
}

/** Local callers may read the full text. AI tools request bounded windows and
 * must bind every continuation to the exact page body and navigation scope. */
export async function readPage(
  tabId?: string | null,
  max = Infinity,
  charOffset = 0,
  expectedSnapshotId?: string,
  onInput?: (input: BrowserReadInput) => void
): Promise<PageTextRange> {
  if (!Number.isSafeInteger(charOffset) || charOffset < 0 || (max !== Infinity && (!Number.isSafeInteger(max) || max < 1)))
    throw new Error('INVALID_PAGE_READ_RANGE')
  if (charOffset > 0 && !expectedSnapshotId) throw new Error('PAGE_VERSION_REQUIRED')
  const t = m.getTab(tabId)
  if (!t) throw new Error('没有打开的网页')
  if (m.isSensitive(t.id) || t.incognito) throw new Error(zh() ? '这个网页设为不发送给 AI（敏感页面或无痕标签）' : 'AI is off on this page')
  const url = canonicalUrl(t.view.webContents.getURL()),
    scope = t.scope
  const r = await m.inPage<PageText>(t.id, READ_PAGE)
  if (m.getTab(t.id) !== t || m.isSensitive(t.id) || t.incognito || t.scope !== scope || canonicalUrl(t.view.webContents.getURL()) !== url)
    throw new Error('Page changed')
  const snapshotId = createHash('sha256')
    .update(JSON.stringify([t.id, scope, url, r.title, r.text, r.selection]))
    .digest('hex')
  if (expectedSnapshotId && expectedSnapshotId !== snapshotId) throw new Error('Page changed')
  if (charOffset > r.text.length) throw new Error('INVALID_PAGE_READ_RANGE')
  let charEnd = Math.min(r.text.length, charOffset + max)
  // UTF-16 coordinates remain stable without returning half a surrogate pair.
  const pairAt = (offset: number) => /[\uD800-\uDBFF]/u.test(r.text[offset - 1] ?? '') && /[\uDC00-\uDFFF]/u.test(r.text[offset] ?? '')
  if (pairAt(charOffset)) throw new Error('INVALID_PAGE_READ_RANGE')
  if (pairAt(charEnd)) charEnd--
  if (charEnd === charOffset && charOffset < r.text.length) throw new Error('PAGE_READ_WINDOW_TOO_SMALL')
  const result: PageTextRange = {
    ...r,
    tabId: t.id,
    snapshotId,
    text: r.text.slice(charOffset, charEnd),
    range: { charOffset, charEnd, totalChars: r.text.length, nextCharOffset: charEnd < r.text.length ? charEnd : null }
  }
  onInput?.(
    browserReadInput(t, scope, url, {
      kind: 'browser_page_text',
      snapshotId,
      title: r.title,
      textHash: payloadHash(result.text),
      selectionHash: payloadHash(result.selection),
      range: result.range
    })
  )
  return result
}

/** 在网页中查找关键词，返回带上下文的片段 */
export async function findInPage(
  query: string,
  tabId?: string | null,
  onInput?: (input: BrowserReadInput) => void
): Promise<{ count: number; matches: string[] }> {
  const { text } = await readPage(tabId, Infinity, 0, undefined, onInput)
  const q = query.trim()
  if (!q) return { count: 0, matches: [] }
  const out: string[] = []
  let count = 0
  for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + q.length)) {
    count++
    if (out.length < 10) out.push(text.slice(Math.max(0, i - 80), i + q.length + 80).replace(/\s+/g, ' '))
  }
  return { count, matches: out }
}

export async function pageLinks(
  tabId?: string | null,
  onInput?: (input: BrowserReadInput) => void
): Promise<{ text: string; href: string }[]> {
  const t = m.getTab(tabId)
  if (!t || t.incognito || m.isSensitive(t.id)) return []
  const scope = t.scope,
    url = canonicalUrl(t.view.webContents.getURL())
  const links = await m.inPage<{ text: string; href: string }[]>(
    t.id,
    `[...document.querySelectorAll('a[href]')].map(a => ({ text: (a.innerText || a.title || '').trim().slice(0, 120), href: a.href })).filter(l => /^https?:/.test(l.href) && l.text).slice(0, 200)`
  )
  if (m.getTab(t.id) !== t || m.isSensitive(t.id) || t.incognito || t.scope !== scope || canonicalUrl(t.view.webContents.getURL()) !== url)
    throw new Error('Page changed')
  onInput?.(
    browserReadInput(t, scope, url, { kind: 'browser_page_links', linksHash: payloadHash(JSON.stringify(links)), count: links.length })
  )
  return links
}

/* ——— 相关笔记旁注（本地向量，不花钱） ——— */

const MIN_SIM = 0.55
const relatedTimers = new Map<string, NodeJS.Timeout>()

export function scheduleRelated(tabId: string): void {
  clearTimeout(relatedTimers.get(tabId))
  relatedTimers.set(
    tabId,
    setTimeout(() => {
      relatedTimers.delete(tabId)
      void related(tabId).catch((e) => log.warn('[browser] related', e))
    }, 1500)
  )
}

async function related(tabId: string): Promise<void> {
  const t = m.getTab(tabId)
  if (!t || t.incognito || m.isSensitive(tabId)) return
  if ((getSettings().browser?.proactivity ?? 'balanced') === 'quiet') return
  const url = t.view.webContents.getURL()
  if (!/^https?:/i.test(url)) return
  const input = await capturePageSimilarity(tabId)
  try {
    const result = await similarTo(input, 8, MIN_SIM)
    input.assertCurrent()
    const hits = result.hits
    const self = canonicalUrl(url)
    const seen = new Set<string>()
    const items: BrowserRelatedItem[] = []
    for (const h of hits) {
      const key = `${h.parentType}:${h.parentId}`
      if (seen.has(key)) continue
      seen.add(key)
      // 本网页自己的资料不算
      if (
        h.parentType === 'source' &&
        getDb().select({ url: sources.url }).from(sources).where(eq(sources.id, h.parentId)).get()?.url === self
      )
        continue
      items.push({ type: h.parentType, id: h.parentId, title: h.title, text: h.text.slice(0, 140) })
      if (items.length >= 3) break
    }
    if (m.getTab(tabId)?.view.webContents.getURL() !== url) return
    input.assertCurrent()
    emit('browser:related', { tabId, url, items })
  } finally {
    input.release()
  }
}
type BrowserRelatedItem = { type: 'note' | 'source'; id: string; title: string; text: string }

/* ——— 下载：可导入的文件自动进入资料库 ——— */

const IMPORTABLE = new Set([
  'pdf',
  'epub',
  'docx',
  'md',
  'txt',
  'html',
  'htm',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'mp3',
  'm4a',
  'wav',
  'mp4',
  'mov',
  'webm',
  'srt',
  'vtt'
])

export async function onDownloaded(path: string, name: string): Promise<void> {
  const ext = extname(name).slice(1).toLowerCase()
  if (!IMPORTABLE.has(ext)) {
    emit('browser:download', { name, sourceId: null, path })
    return
  }
  try {
    const r = await importPaths([path])
    const src = r.imported[0]
    emit('browser:download', { name, sourceId: src?.id ?? null, path })
  } catch (e) {
    log.warn('[browser] import download', e)
    emit('browser:download', { name, sourceId: null, path })
  }
}

/* ——— 离开时的回顾：把高亮与问答整理成笔记 ——— */

/** 关闭标签页时是否提示整理：停留超过 5 分钟、有过提问或批注、主动程度不是“安静” */
export function shouldRecap(tabId: string): { sourceId: string; title: string; highlights: number; questions: number } | null {
  if ((getSettings().browser?.proactivity ?? 'balanced') === 'quiet') return null
  const info = m.recapInfo(tabId)
  const minutes = getSettings().browser?.proactivity === 'active' ? 2 : 5
  if (!info?.sourceId || info.minutes < minutes || info.interactions < 1) return null
  const src = getDb().select({ title: sources.title }).from(sources).where(eq(sources.id, info.sourceId)).get()
  if (!src) return null
  const highlights = listAnnotations('source', info.sourceId).length
  const questions = threadsOf(info.sourceId).length
  if (!highlights && !questions) return null
  return { sourceId: info.sourceId, title: src.title, highlights, questions }
}

/** 挂在这份资料上的就地提问（问题与回答） */
function threadsOf(sourceId: string): {
  q: string
  a: string
  conversationId: string
  messageId: string
  context: string | null
  questionId: string
  questionHash: string
  answerHash: string
}[] {
  const storage = chatStorage()
  const convs = storage.allConversations({ kinds: ['inline'], parentId: sourceId, limit: 20 })
  const out: ReturnType<typeof threadsOf> = []
  for (const c of convs.slice(-20)) {
    const ms = storage.listMessages(c.id)
    const question = ms.find((x) => x.role === 'user'),
      q = question?.content ?? ''
    const answer = ms.find((x) => x.role === 'assistant' && x.status === 'done')
    if (q && answer?.content)
      out.push({
        q: q.slice(0, 500),
        a: answer.content.slice(0, 1200),
        conversationId: c.id,
        messageId: answer.id,
        context: answer.context,
        questionId: question!.id,
        questionHash: payloadHash(q),
        answerHash: payloadHash(answer.content)
      })
  }
  return out
}

const RecapSchema = z.object({
  rows: z
    .array(
      z.object({
        cue: z.string().max(120).describe('线索：一个能检验自己是否理解的问题'),
        body: z.string().max(600).describe('笔记：用户自己的理解，简洁，可以用列表'),
        quote: z.string().max(200).optional().describe('依据：网页原文中的一句（来自高亮或问答）')
      })
    )
    .min(1)
    .max(5)
})

/** 把一份网页资料上的高亮、批注与问答整理成 1–5 行康奈尔笔记（提案，需确认） */
export async function recapToNote(sourceId: string, noteId: string | null): Promise<{ noteId: string; proposalId: string }> {
  const s = getSettings(),
    storage = chatStorage()
  if (!s.ai.chat.providerId || !s.ai.chat.model) throw new Error(zh() ? '还没有设置 AI 模型' : 'No AI model configured')
  const src = getDb().select({ title: sources.title, url: sources.url }).from(sources).where(eq(sources.id, sourceId)).get()
  if (!src) throw new Error('Source not found')
  const anns = listAnnotations('source', sourceId),
    allQa = threadsOf(sourceId),
    qa = allQa.filter(
      (thread) =>
        !!messageEvidenceDependencies(thread.context, thread.messageId, storage.connection) &&
        attachmentHistoryReadable(thread.context, thread.conversationId, storage.connection)
    ),
    opened = currentRepresentationVault(),
    rootRef = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: sourceId },
    sourceStamp = () =>
      payloadHash(
        JSON.stringify([
          getDb().select({ title: sources.title, url: sources.url }).from(sources).where(eq(sources.id, sourceId)).get(),
          listAnnotations('source', sourceId),
          storage.connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(sourceId),
          sourceEvidenceDependencyGraphs(storage.connection, sourceId)
        ])
      ),
    capturedSource = sourceStamp(),
    artifactRef = uuidv7(),
    metadata = { source: src, annotations: anns },
    // Stored selectors and Q&A are metadata, not certified source quotations.
    // Keep their inherited origins and the URL actually consumed by this recap;
    // a later source edit must not erase restrictions on an earlier output.
    sourceDependencies = mergeEvidenceDependencies(artifactRef, [
      captureRootMetadataDependencies(opened, artifactRef, rootRef, metadata),
      ...(src.url ? [captureWebMetadataDependencies(opened, artifactRef, src.url, metadata)] : [])
    ]),
    dependencies = mergeEvidenceDependencies(artifactRef, [
      sourceDependencies,
      ...qa.map((thread) => messageEvidenceDependencies(thread.context, thread.messageId, storage.connection))
    ]),
    sourceContext = JSON.stringify({ evidenceDependencies: sourceDependencies })
  const provenance = new Map(qa.map((thread) => [thread.conversationId, conversationAttachmentIds(thread.conversationId)])),
    steps = new Map(qa.map((thread) => [thread.messageId, storage.message(thread.messageId)?.steps]))
  const assertInputs = (): void => {
    storage.assertLive()
    if (getSqlite() !== storage.connection || opened.connection !== storage.connection || sourceStamp() !== capturedSource)
      throw new Error('RECAP_INPUT_UNAVAILABLE')
    if (!canReadSource(sourceId, null, storage.connection)) throw new Error('RECAP_SOURCE_UNAVAILABLE')
    if (!historyEvidenceDependenciesReadable(sourceContext, '', storage.connection)) throw new Error('RECAP_INPUT_UNAVAILABLE')
    for (const thread of qa) {
      storage.requireConversation(thread.conversationId)
      const question = storage.message(thread.questionId),
        answer = storage.message(thread.messageId)
      if (
        !question ||
        !answer ||
        payloadHash(question.content) !== thread.questionHash ||
        payloadHash(answer.content) !== thread.answerHash ||
        answer.context !== thread.context ||
        answer.steps !== steps.get(thread.messageId) ||
        !attachmentHistoryReadable(thread.context, thread.conversationId, storage.connection)
      )
        throw new Error('RECAP_INPUT_UNAVAILABLE')
      for (const id of provenance.get(thread.conversationId)!)
        if (!canReadSource(id, thread.conversationId, storage.connection)) throw new Error('RECAP_INPUT_UNAVAILABLE')
    }
  }
  assertInputs()
  if (!anns.length && !qa.length) throw new Error('RECAP_INPUT_UNAVAILABLE')
  const operation = storage.operation(qa.map((thread) => thread.conversationId))
  try {
    const material = [
      anns.length
        ? `高亮与批注：\n${anns.map((a) => `- ${a.motivation === 'questioning' ? '［存疑］' : ''}“${a.selector.quote ?? ''}”${a.body ? ` —— ${a.body}` : ''}`).join('\n')}`
        : '',
      qa.length ? `就地问答：\n${qa.map((x) => `问：${x.q}\n答：${x.a}`).join('\n\n')}` : '',
      qa.length !== allQa.length ? '部分旧问答因来源授权失效或依赖记录缺失，已从本次素材省略；不要猜测或复述它们。' : ''
    ]
      .filter(Boolean)
      .join('\n\n')
    const out = await structured({
      signal: operation.signal,
      guard: () => {
        operation.guard()
        assertInputs()
      },
      purpose: 'browser',
      providerId: s.ai.chat.providerId,
      model: quickModel(s.ai.chat.providerId, s.ai.chat.model),
      system: zh()
        ? '你帮学习者把读网页时留下的高亮、批注和问答，整理成康奈尔笔记的几行。每行：线索是一个能检验理解的问题；笔记写要点，保留用户批注里的原意和措辞，不要补充材料中没有的知识；不要写“用户批注”“来自高亮”之类的标注，直接写内容。宁少勿滥，1–5 行。'
        : 'Turn the learner’s highlights, comments and Q&A from a web page into 1–5 Cornell rows. Cue: a question that tests understanding. Note: the key points, keeping the learner’s own wording. Do not add knowledge not in the material, and do not label text as “user comment” or “highlight”; just write the content.',
      prompt: `网页：《${src.title}》\n\n${material}`,
      schema: RecapSchema
    })
    operation.guard()
    assertInputs()
    const effects: (() => void)[] = [],
      afterCommit = (effect: () => void) => effects.push(effect),
      result = storage.connection
        .transaction(() => {
          operation.guard()
          assertInputs()
          let target = noteId && getNote(noteId) ? noteId : null
          if (!target) target = createNote({ title: zh() ? `《${src.title}》阅读笔记` : `Reading notes: ${src.title}` }).id
          const link = (text: string) => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href: sourceHref(sourceId) } }] })
          const p = createProposal(
            {
              noteId: target,
              title: zh() ? `整理《${src.title}》的阅读` : `Reading notes from ${src.title}`,
              sources: [{ type: 'source', id: sourceId }],
              ops: out.rows.map((r) => ({
                op: 'insert_row' as const,
                afterRowId: null,
                cue: markdownToNodes(r.cue),
                body: [
                  ...markdownToNodes(r.body),
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: zh() ? '出处：' : 'Source: ' },
                      link(`《${src.title}》${r.quote ? `“${r.quote.slice(0, 40)}”` : ''}`)
                    ]
                  }
                ]
              }))
            },
            afterCommit
          )
          protectProposalAttachments(p.id, [...new Set([...provenance.values()].flat())], afterCommit)
          protectProposalEvidence(p.id, dependencies, afterCommit)
          return { noteId: target, proposalId: p.id }
        })
        .immediate()
    for (const effect of effects) effect()
    return result
  } finally {
    operation.release()
  }
}
