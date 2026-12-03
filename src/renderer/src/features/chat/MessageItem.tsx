import { useQuery } from '@tanstack/react-query'
import { ReplySelectionContext, useReplySelection } from '../assist/replySelection'
import { elementRect, useAssist } from '../assist/store'
import { MessageReadiness } from './MessageReadiness'
import { MessageAttachments } from '../attachments/ConversationAttachments'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useMoney } from '@/lib/money'
import { useTranslation } from 'react-i18next'
import { Streamdown } from 'streamdown'
import {
  Brain,
  NotebookText,
  FileText,
  CircleAlert,
  Archive,
  Sparkles,
  Copy,
  Check,
  LoaderCircle,
  CircleX,
  ListChecks,
  ArrowUpRight,
  Library,
  Globe,
  Activity
} from 'lucide-react'
import type { AgentStep, ChatMessage, Citation } from '@shared/types'
import { webOriginLabel } from '@shared/retrieval'
import { useSettings } from '@/lib/queries'
import { Button } from '@/components/ui/button'
import { api, cn, formatDate } from '@/lib/utils'
import { useApp } from '@/store/app'
import { healthLocation } from '@/features/knowledgeHealth/location'
import { SourceComparison } from '@/features/knowledgeHealth/SourceComparison'
import { Tip } from '@/components/ui/primitives'
import { DialogParts as D } from '@/components/ui/dialog'
import { ApprovalCard, BudgetNotice, StepLinkButton, budgetKind } from '@/features/agent/ChatCards'
import { UiFence } from '@/features/ui/UiFence'
import { UiMessageProvider } from '@/features/ui/context'
import { annotateUiFences, uiAnswerText, mapOutsideFences } from '@shared/ui/fences'
import type { UiEvent } from '@shared/ui/events'
import { MermaidFence } from './MermaidFence'
import { Message, MessageContent, MessageFooter } from '@/components/ai-elements/message'
import { Bubble, BubbleContent } from '@/components/ai-elements/bubble'
import { Marker, MarkerContent, MarkerIcon } from '@/components/ai-elements/marker'
import { Trace, TraceContent, TraceTrigger, TraceLine } from '@/components/ai-elements/trace'
import { InlineCitation, Source } from '@/components/ai-elements/inline-citation'
import { ContextUsage } from '@/components/ai-elements/context'
import { ReplyAnimationBoundary } from './ReplyAnimationBoundary'
import { citedOriginalTarget, openCitation } from './citationNavigation'

export { openCitation } from './citationNavigation'

const plainPlugins = { renderers: [{ language: 'mermaid', component: MermaidFence }] }
const uiPlugins = { renderers: [...plainPlugins.renderers, { language: 'jiwei-ui', component: UiFence }] }
const replyAnimation = { animation: 'blurIn', sep: 'char', duration: 220, stagger: 12, maxBacklogMs: 160 } as const

/** Keep the final delta visible long enough to finish its reveal, without delaying chat state. */
function useReplyAnimating(status: ChatMessage['status'], body: RefObject<HTMLDivElement | null>): boolean {
  const [tail, setTail] = useState(status === 'streaming')
  useEffect(() => {
    if (status === 'streaming') {
      setTail(true)
      return
    }
    if (status !== 'done') {
      setTail(false)
      return
    }
    if (!tail) return
    // Streamdown's backlog cap is soft; wait for the actual final characters,
    // including their stagger. Cancellation (e.g. reduced motion) also settles.
    const animations =
      body.current
        ?.getAnimations({ subtree: true })
        .filter(
          (animation) =>
            animation instanceof CSSAnimation &&
            (animation.animationName === 'sd-blurIn' || animation.animationName === 'sd-markerIn') &&
            animation.playState !== 'finished'
        ) ?? []
    let current = true
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (current) setTail(false)
    })
    return () => {
      current = false
    }
  }, [status, tail, body])
  return status === 'streaming' || (status === 'done' && tail)
}

function citationSite(c: Citation): string {
  if (c.site) return c.site
  try {
    return c.url ? new URL(c.url).hostname : ''
  } catch {
    return ''
  }
}

function inspectAnswer(messageId: string, conversationId: string): void {
  void useApp.getState().openSettings({
    tab: 'knowledge-health',
    location: { tab: 'evidence' },
    answerTarget: { messageId, conversationId, citationNo: null }
  })
}

function CiteChip({ n, citation, onOpen }: { n: number; citation?: Citation; onOpen: (citation: Citation) => void }) {
  const { t } = useTranslation()
  if (!citation) return <sup className="text-subtle">[{n}]</sup>
  const web = citation.parentType === 'web'
  const site = web ? citationSite(citation) : ''
  return (
    <InlineCitation
      title={
        web
          ? [site, citation.title].filter(Boolean).join(' · ')
          : citation.evidence?.unitKind === 'native_annotation'
            ? `${t('annotate.comment')} · ${citation.title}`
            : citation.title
      }
      preview={citation.snippet}
      onClick={() => onOpen(citation)}
      className={cn('cite-chip', web && 'cite-chip-web')}
      aria-label={`[${n}] ${citation.title}`}
      data-testid={web ? 'web-cite-chip' : undefined}
    >
      {n}
    </InlineCitation>
  )
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function Reasoning({ text, streaming, seconds }: { text: string; streaming: boolean; seconds: number | null }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <Trace open={open} onOpenChange={setOpen} className="mb-3">
      <TraceTrigger icon={<Brain className={cn(streaming && 'animate-pulse text-accent')} />}>
        {streaming ? t('chat.thinking') : seconds ? t('chat.thoughtFor', { s: seconds }) : t('chat.thought')}
      </TraceTrigger>
      <TraceContent className="whitespace-pre-wrap">{text}</TraceContent>
    </Trace>
  )
}

/** 提案类步骤：需要用户到笔记里确认，始终显示 */
const isProposal = (s: AgentStep): boolean =>
  s.tool.startsWith('note_') && !['note_read', 'note_find', 'note_create'].includes(s.tool) && !s.approval

function StepRow({ s }: { s: AgentStep }) {
  const { t } = useTranslation()
  const open = (): void => {
    if (!s.link) return
    if (s.link.type === 'note') useApp.getState().openNote(s.link.id)
    else useApp.getState().openSource(s.link.id)
  }
  return (
    <li className="flex items-start gap-2 text-xs">
      <TraceLine status={s.status}>
        {s.status === 'running' || s.status === 'waiting' ? (
          <LoaderCircle className="mt-px size-3.5 shrink-0 animate-spin text-accent" />
        ) : s.status === 'denied' ? (
          <CircleX className="mt-px size-3.5 shrink-0 text-subtle" />
        ) : s.status === 'error' ? (
          <CircleX className="mt-px size-3.5 shrink-0 text-danger" />
        ) : (
          <Check className="mt-px size-3.5 shrink-0 text-accent" />
        )}
        <span className="min-w-0 flex-1">
          <span className={cn('text-muted', s.status === 'error' && 'text-danger')}>{s.label}</span>
          {s.detail && <span className="block text-2xs break-all text-subtle">{s.detail}</span>}
        </span>
        {s.link && !isProposal(s) && s.status === 'done' && s.link.type !== 'note' && s.link.type !== 'source' && (
          <StepLinkButton link={s.link} />
        )}
        {s.link && isProposal(s) && s.status === 'done' && (
          <button onClick={open} className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-accent hover:underline">
            {t('chat.reviewProposal')}
            <ArrowUpRight className="size-3" />
          </button>
        )}
      </TraceLine>
    </li>
  )
}

function Steps({ steps, streaming }: { steps: AgentStep[]; streaming: boolean }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const proposals = steps.filter(isProposal)
  const approvals = steps.filter((s) => s.approval)
  const others = steps.filter((s) => !isProposal(s) && !s.approval)
  const expanded = open || streaming
  return (
    <div className="mb-3 flex flex-col gap-1.5">
      {others.length > 0 && (
        <Trace open={expanded} onOpenChange={setOpen}>
          <TraceTrigger icon={<ListChecks />}>{t('chat.steps', { count: others.length })}</TraceTrigger>
          <TraceContent>
            <ul className="flex flex-col gap-2">
              {others.map((s) => (
                <StepRow key={s.id} s={s} />
              ))}
            </ul>
          </TraceContent>
        </Trace>
      )}
      {approvals.length > 0 && (
        <div className="space-y-1.5">
          {approvals.map((s) => (
            <ApprovalCard key={s.id} step={s} />
          ))}
        </div>
      )}
      {proposals.length > 0 && (
        <ul className="space-y-1 rounded-lg border border-accent/25 bg-accent-soft/40 px-3 py-2">
          {proposals.map((s) => (
            <StepRow key={s.id} s={s} />
          ))}
        </ul>
      )}
    </div>
  )
}

function CitationCard({ c, onOpen }: { c: Citation; onOpen: (citation: Citation) => void }) {
  const { t, i18n } = useTranslation()
  const web = c.parentType === 'web'
  const date = c.parentType === 'note' ? c.updatedAt : (c.learnedAt ?? c.updatedAt)
  const dateLabel =
    date === null || (!web && !date)
      ? ''
      : web && c.learnedAt === null
        ? t('retrieval.snapshot.fetchedAt', { date: formatDate(date, i18n.language) })
        : formatDate(date, i18n.language)
  return (
    <Source
      onClick={() => onOpen(c)}
      className="group flex w-full gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-hover"
      data-testid={web ? 'web-citation-card' : undefined}
    >
      <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded bg-accent-soft font-mono text-2xs text-accent">{c.n}</span>
      <span className="min-w-0 flex-1">
        {c.webOrigin && (
          <span className="mb-1 block text-2xs text-muted">{webOriginLabel(c.webOrigin, i18n.language.startsWith('zh'))}</span>
        )}
        <span className={cn('flex items-center gap-1.5 text-xs text-fg', web && 'flex-wrap')}>
          {c.parentType === 'note' ? (
            <NotebookText className="size-3.5 shrink-0 text-subtle" />
          ) : web ? (
            <Globe className="size-3.5 shrink-0 text-subtle" />
          ) : (
            <FileText className="size-3.5 shrink-0 text-subtle" />
          )}
          <span className="min-w-0 truncate font-medium">{c.title || t('common.untitled')}</span>
          {web && <span className="min-w-0 truncate text-2xs text-subtle">{citationSite(c)}</span>}
          {!web && c.locator && (
            <span className="shrink-0 text-2xs text-subtle">
              {c.evidence?.unitKind === 'native_annotation'
                ? t('annotate.comment')
                : c.locator.replace('page=', 'p.').replace('chapter=', '§')}
            </span>
          )}
          {web && c.snippetOnly && (
            <span className="shrink-0 rounded bg-sunken px-1 text-2xs text-subtle" data-testid="web-citation-snippet">
              {t('retrieval.citation.snippet')}
            </span>
          )}
          {web && c.meta?.doi && (
            <span className="shrink-0 rounded bg-sunken px-1 text-2xs text-subtle" data-testid="web-citation-academic">
              {t('retrieval.citation.academic')}
            </span>
          )}
          {web && c.suspicious && (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-[#b8862b]" data-testid="web-citation-suspicious">
              <CircleAlert className="size-3" />
              {t('retrieval.citation.suspicious')}
            </span>
          )}
          {c.status === 'outdated' && (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-subtle">
              <Archive className="size-3" />
              {t('notes.status.outdated')}
            </span>
          )}
          {c.status === 'disputed' && (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-[#b8862b]">
              <CircleAlert className="size-3" />
              {t('notes.status.disputed')}
            </span>
          )}
          {c.origin === 'ai' && <Sparkles className="size-3 shrink-0 text-subtle" />}
          {(c.projectSource || c.via) && (
            <span className="shrink-0 rounded bg-sunken px-1 text-2xs text-subtle">
              {t(c.projectSource ? 'projects.sourceBasis' : `chat.via.${c.via}`)}
            </span>
          )}
          <span className="ml-auto shrink-0 text-2xs text-subtle">{dateLabel}</span>
        </span>
        <span className="mt-0.5 line-clamp-2 block text-2xs leading-relaxed text-muted">{c.snippet.replace(/^#{1,6}\s+/gm, '')}</span>
      </span>
    </Source>
  )
}

/** 回复选择题（v0.7.6）：对话页与 AI 面板监听这个事件，把选项当作用户的回答发出 */
export const REPLY_EVENT = 'jiwei:reply'
export type ReplyDetail = { conversationId: string; text: string; uiEvent?: UiEvent }
export function replyInConversation(conversationId: string, text: string, uiEvent?: UiEvent): void {
  window.dispatchEvent(new CustomEvent<ReplyDetail>(REPLY_EVENT, { detail: { conversationId, text, uiEvent } }))
}

function CloudReadOption({ url, conversationId }: { url: string; conversationId: string }) {
  const { t, i18n } = useTranslation()
  const { data: settings } = useSettings()
  const [reviewing, setReviewing] = useState(false)
  const [sent, setSent] = useState(false)
  if (!settings?.retrieval.cloudReader || sent) return null
  return (
    <div className="mt-3 space-y-2 rounded-lg border border-border p-3 text-xs" data-testid="cloud-read-option">
      <p className="break-all text-muted">
        {t('retrieval.cloud.requestUrl')}：{url}
      </p>
      {reviewing ? (
        <>
          <p className="leading-relaxed text-muted">{t('retrieval.cloud.notice')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setSent(true)
                replyInConversation(
                  conversationId,
                  i18n.language.startsWith('zh') ? '用 DeepSeek 读取这个公开网址：' + url : 'Use DeepSeek to read this public URL: ' + url
                )
              }}
            >
              {t('retrieval.cloud.confirm')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setReviewing(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setReviewing(true)}>
          {t('retrieval.cloud.action')}
        </Button>
      )}
    </div>
  )
}

/** AI 的选择题（ask_user）：只有最新一条回答上的可以点 */
function Choices({ step, conversationId, active }: { step: AgentStep; conversationId: string; active: boolean }) {
  const [picked, setPicked] = useState<string | null>(null)
  if (!step.choices) return null
  return (
    <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label={step.choices.question} data-testid="ask-choices">
      {step.choices.options.map((o) => (
        <Button
          size="sm"
          variant={picked === o ? 'primary' : 'outline'}
          key={o}
          disabled={!active || !!picked}
          onClick={() => {
            setPicked(o)
            replyInConversation(conversationId, o)
          }}
          className="h-auto max-w-full rounded-full py-2 whitespace-normal"
        >
          {o}
        </Button>
      ))}
    </div>
  )
}

/** 依据（v0.7.6）：默认折叠成一行，不抢回答正文的视觉；展开后列出引用的笔记与资料片段 */
function Basis({ citations, onOpen }: { citations: Citation[]; onOpen: (citation: Citation) => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const counts = new Map<string, number>()
  for (const c of citations) if (c.via) counts.set(c.via, (counts.get(c.via) ?? 0) + 1)
  const order = ['keyword', 'semantic', 'both', 'context'] as const
  const via = order
    .filter((k) => counts.get(k))
    .map((k) => `${t(`chat.via.${k}`)} ${counts.get(k)}`)
    .join(' · ')
  const web = citations.filter((c) => c.parentType === 'web').length,
    project = citations.filter((c) => c.projectSource).length,
    kb = citations.length - web - project
  const title = [
    kb || web ? t(`retrieval.basis.${kb && web ? 'both' : web ? 'web' : 'kb'}`, { kb, web }) : '',
    project ? `${t('projects.sourceBasis')} ${project}` : ''
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <Trace open={open} onOpenChange={setOpen} className="mt-3" data-testid="answer-basis">
      <Tip label={t('chat.basisHint')} side="top">
        <TraceTrigger icon={<Library />} aria-label={open ? t('chat.basisHide') : t('chat.basisShow')}>
          {title}
          {via && <span className="text-2xs text-subtle/80">· {via}</span>}
        </TraceTrigger>
      </Tip>
      <TraceContent>
        <div className="rounded-xl border border-border bg-surface/60 py-1">
          {citations.map((c) => (
            <CitationCard key={c.n} c={c} onOpen={onOpen} />
          ))}
        </div>
      </TraceContent>
    </Trace>
  )
}

/**
 * compact：就地卡片中使用，隐藏用量信息。
 * plain：不是知识库问答（费曼练习、复盘追问），不显示“没有引用知识库”的提示。
 */
export function MessageItem({
  m,
  compact,
  replyRestricted,
  plain,
  grounded,
  last
}: {
  m: ChatMessage
  compact?: boolean
  replyRestricted?: boolean
  plain?: boolean
  grounded?: boolean
  /** 最新一条：其中的选择题可以点 */
  last?: boolean
}) {
  const { t, i18n } = useTranslation()
  const money = useMoney()
  const [copied, setCopied] = useState(false)
  const [citedOriginal, setCitedOriginal] = useState<(NonNullable<ReturnType<typeof citedOriginalTarget>> & { title: string }) | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const animating = useReplyAnimating(m.status, bodyRef)
  useReplySelection(bodyRef, m.role === 'assistant' && !!m.content)
  const [threadsOpen, setThreadsOpen] = useState(false)
  const { data: threads = [] } = useQuery({
    queryKey: ['threads', m.id],
    queryFn: () => api.chat.threads(m.id),
    enabled: m.role === 'assistant' && m.status === 'done' && !plain
  })
  const byN = useMemo(() => new Map(m.citations.map((c) => [c.n, c])), [m.citations])
  // 引用标记 [n] → 可点击的编号（代码块中的不处理）
  const md = useMemo(() => {
    return annotateUiFences(
      mapOutsideFences(m.content, (p) =>
        p.replace(/[[［](\d+)[\]］]/gu, (marker, number: string) =>
          /^\[\d{1,2}\]$/u.test(marker) || byN.has(Number(number)) ? `[${number}](#cite-${number})` : marker
        )
      )
    )
  }, [byN, m.content])

  if (m.role === 'user') {
    return (
      <Message align="end">
        <MessageContent>
          <Bubble align="end" variant="muted">
            <BubbleContent className="whitespace-pre-wrap">
              {m.content}
              {!!m.attachments?.length && <MessageAttachments items={m.attachments} conversationId={m.conversationId} />}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    )
  }

  const streaming = m.status === 'streaming'
  const openAnswerCitation = (citation: Citation) => {
    const target = !plain && citedOriginalTarget(citation)
    if (target) setCitedOriginal({ ...target, title: citation.title })
    else openCitation(citation, m.conversationId)
  }
  const components = {
    a: ({ href, children }: { href?: string; children?: ReactNode }) => {
      const cite = href?.match(/^#cite-(\d+)$/)
      if (cite) return <CiteChip n={Number(cite[1])} citation={byN.get(Number(cite[1]))} onOpen={openAnswerCitation} />
      return (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      )
    }
  }
  const seconds = m.usage ? Math.round(m.usage.durationMs / 1000) : null
  const cloudOrigin = m.citations.find((citation) => citation.webOrigin)?.webOrigin ?? m.steps.find((step) => step.webOrigin)?.webOrigin
  const copy = (): void => {
    void navigator.clipboard.writeText(uiAnswerText(m.content).replace(/\[(\d{1,2})\]/g, ''))
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <Message className="group/msg">
      {citedOriginal && (
        <D.Root open onOpenChange={(open) => !open && setCitedOriginal(null)}>
          <D.Portal>
            <D.Overlay />
            <D.Content
              placement="center"
              data-testid="chat-cited-original"
              className="h-[min(85vh,800px)] w-[min(92vw,960px)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden p-4"
            >
              <D.Title className="truncate">{citedOriginal.title || t('common.untitled')}</D.Title>
              <D.Description className="sr-only">{t('chat.citedOriginal')}</D.Description>
              <SourceComparison
                ref={citedOriginal.ref}
                location={citedOriginal.location}
                initialView="original"
                conversationId={m.conversationId}
                onReturn={() => setCitedOriginal(null)}
                returnLabel={t('chat.returnToAnswer')}
              />
            </D.Content>
          </D.Portal>
        </D.Root>
      )}
      <MessageContent>
        <Bubble variant="ghost" className="w-full">
          <BubbleContent className="w-full">
            {m.reasoning && <Reasoning text={m.reasoning} streaming={streaming && !m.content} seconds={seconds} />}
            {m.steps.length > 0 && <Steps steps={m.steps} streaming={streaming} />}
            {m.content ? (
              <div
                ref={bodyRef}
                className="chat-md select-text"
                data-reply-id={plain ? undefined : m.id}
                data-conversation-id={m.conversationId}
                data-streaming={streaming ? 'true' : undefined}
                data-reply-restricted={replyRestricted ? 'true' : undefined}
              >
                <ReplySelectionContext.Provider
                  value={{
                    messageId: plain ? undefined : m.id,
                    conversationId: m.conversationId,
                    streaming,
                    restricted: !!replyRestricted
                  }}
                >
                  <UiMessageProvider message={m} isLatest={!!last} compact={!!compact}>
                    <ReplyAnimationBoundary animating={animating} root={bodyRef}>
                      <Streamdown
                        // 两种模式采用不同的块树；组件回答保持流式树，结束只停止动画，保留组件实例。
                        mode={plain && !animating ? 'static' : 'streaming'}
                        isAnimating={animating}
                        animated={replyAnimation}
                        components={components as never}
                        controls={{ code: true, table: true, mermaid: false }}
                        plugins={plain ? plainPlugins : uiPlugins}
                      >
                        {md}
                      </Streamdown>
                    </ReplyAnimationBoundary>
                  </UiMessageProvider>
                </ReplySelectionContext.Provider>
              </div>
            ) : (
              streaming &&
              !m.reasoning &&
              !m.steps.length && (
                <Marker role="status" aria-label={t('chat.thinking')}>
                  <MarkerIcon>
                    <LoaderCircle className="animate-spin" />
                  </MarkerIcon>
                  <MarkerContent>{t('chat.thinking')}</MarkerContent>
                </Marker>
              )
            )}
            {m.status === 'done' &&
              m.steps
                .filter((s) => s.choices)
                .slice(-1)
                .map((s) => <Choices key={s.id} step={s} conversationId={m.conversationId} active={!!last} />)}
            {m.status === 'error' && budgetKind(m.error) && <BudgetNotice error={m.error!} />}
            {m.status === 'error' && !budgetKind(m.error) && (
              <div className="mt-2 flex items-start gap-2 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-all">{m.error}</span>
              </div>
            )}
            {m.status === 'stopped' && <p className="mt-2 text-2xs text-subtle">{t('chat.stopped')}</p>}
            {!streaming && m.historyOmissions && (
              <div
                data-testid="chat-history-omission"
                role="status"
                className="mt-2 flex items-start gap-2 text-2xs leading-relaxed text-muted"
              >
                <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <p>{t('chat.historyOmitted')}</p>
              </div>
            )}

            {!!last &&
              !streaming &&
              m.status !== 'stopped' &&
              !replyRestricted &&
              m.steps
                .filter((step) => step.cloudRead)
                .map((step) => <CloudReadOption key={step.id} url={step.cloudRead!.url} conversationId={m.conversationId} />)}
            {cloudOrigin && (
              <p className="mt-3 text-xs text-muted" data-testid="cloud-answer-origin">
                {webOriginLabel(cloudOrigin, i18n.language.startsWith('zh'))}
              </p>
            )}

            <MessageReadiness message={m} />
            {m.citations.length > 0 && <Basis citations={m.citations} onOpen={openAnswerCitation} />}
            {!plain &&
              !grounded &&
              m.status === 'done' &&
              !m.readiness?.length &&
              m.citations.length === 0 &&
              m.steps.length === 0 &&
              m.content && <p className="mt-2 text-2xs text-subtle">{t('chat.generalOnly')}</p>}

            {threads.length > 0 && !replyRestricted && (
              <div className="mt-2 text-xs text-muted">
                <button
                  className="rounded px-1 py-1 hover:bg-sunken hover:text-accent"
                  aria-expanded={threadsOpen}
                  onClick={() => setThreadsOpen(!threadsOpen)}
                >
                  {t('assist.replyThreads', { count: threads.length })}
                </button>
                {threadsOpen && (
                  <div className="mt-1 space-y-1 rounded-lg border border-border p-2">
                    {threads.map((thread) => (
                      <button
                        key={thread.id}
                        className="block w-full rounded px-2 py-1 text-left hover:bg-sunken"
                        onClick={async (event) => {
                          const rect = elementRect(event.currentTarget)
                          const messages = await api.chat.messages(thread.id)
                          const question = messages.find((message) => message.role === 'user')?.content ?? thread.title
                          if (thread.anchor)
                            useAssist
                              .getState()
                              .openCard({ anchor: thread.anchor, rect, conversationId: thread.id, action: 'ask', question })
                        }}
                      >
                        <span className="block line-clamp-1 font-kai">{thread.anchor?.quote}</span>
                        <span className="block line-clamp-1 text-2xs text-subtle">{thread.title}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </BubbleContent>
        </Bubble>
        {m.role === 'assistant' && !streaming && !replyRestricted && (
          <Button variant="ghost" size="sm" data-testid="chat-check-answer" onClick={() => inspectAnswer(m.id, m.conversationId)}>
            <ListChecks data-icon="inline-start" />
            {t('chat.checkAnswer')}
          </Button>
        )}
        {m.role === 'assistant' && !streaming && !replyRestricted && (
          <Button
            variant="ghost"
            size="sm"
            data-testid="chat-retrieval-diagnostics"
            onClick={async () => {
              const opened = await useApp.getState().openSettings({ tab: 'knowledge-health', location: { tab: 'retrieval' } })
              if (opened) healthLocation.updateSession({ traceTarget: { messageId: m.id, conversationId: m.conversationId } })
            }}
          >
            <Activity data-icon="inline-start" />
            {i18n.language.startsWith('zh') ? '检索诊断' : 'Retrieval diagnostics'}
          </Button>
        )}
        {((!streaming && m.content) || (streaming && !compact)) && (
          <MessageFooter className="flex-wrap gap-x-2 gap-y-1">
            {!streaming && (
              <Tip label={t('chat.copy')} side="top">
                <Button onClick={copy} size="icon-sm" variant="ghost" aria-label={t('chat.copy')}>
                  {copied ? <Check /> : <Copy />}
                </Button>
              </Tip>
            )}
            {!compact && m.model && <span className="font-mono break-all">{m.model}</span>}
            {!compact && m.effort && <span>· {t('chat.effortLabel', { level: t(`ai.efforts.${m.effort}`) })}</span>}
            {!compact && m.usage && (
              <ContextUsage>
                · {fmtTokens(m.usage.inputTokens)} → {fmtTokens(m.usage.outputTokens)} tokens
                {m.usage.reasoningTokens ? `（${t('chat.reasoningTokens', { n: fmtTokens(m.usage.reasoningTokens) })}）` : ''}
                {m.usage.cost !== null ? ` · ≈${money.format(m.usage.cost)}` : ''} · {(m.usage.durationMs / 1000).toFixed(1)}s
              </ContextUsage>
            )}
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  )
}
