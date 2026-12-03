import { useShallow } from 'zustand/react/shallow'
import { requestPhoneUpload } from '../capture/PhoneDialog'
import { citedOriginalTarget, openLocalEvidence } from '../chat/citationNavigation'
import { SourceComparison } from '../knowledgeHealth/SourceComparison'
import type { KnowledgeSearchResult } from '@shared/types'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CommandParts as Command } from '@/components/ui/command'
import { DialogParts as D } from '@/components/ui/dialog'
import { useTranslation } from 'react-i18next'
import { NotebookText, PenLine, Library, Settings, Trash2, Home, Layers, GraduationCap, Sprout, Network, Globe, Sun, Sparkles, Target, CalendarDays, BarChart3, Scale, FileText, Search } from 'lucide-react'
import { useApp } from '@/store/app'
import { useNotes } from '@/lib/queries'
import { useCreateNote } from '@/lib/shortcuts'
import { api, cn, modKey } from '@/lib/utils'
import { Kbd } from '@/components/ui/shadcn-primitives'

const itemCls =
  'flex h-10 cursor-default items-center gap-3 rounded-lg px-3 text-sm text-fg data-[selected=true]:bg-accent-soft data-[selected=true]:text-accent [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-subtle data-[selected=true]:[&_svg]:text-accent'

/** 搜到用量看板的词（v0.7.5） */
const USAGE_WORDS = ['用量', '费用', '花费', '花销', 'token', 'usage', 'cost', 'spend', '账单', '余额']

export function CommandPalette() {
  const { t } = useTranslation()
  const { paletteOpen, setPaletteOpen, openNote, setView, setSettingsOpen } = useApp(
    useShallow((state) => ({
      paletteOpen: state.paletteOpen,
      setPaletteOpen: state.setPaletteOpen,
      openNote: state.openNote,
      setView: state.setView,
      setSettingsOpen: state.setSettingsOpen
    }))
  )
  const [q, setQ] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [original, setOriginal] = useState<(NonNullable<ReturnType<typeof citedOriginalTarget>> & { title: string }) | null>(null)
  const query = q.trim()
  const searching = paletteOpen && !!query && submitted === query
  const knowledge = useQuery({
    queryKey: ['knowledge-search', submitted],
    enabled: searching,
    queryFn: () => api.knowledge.searchWithStatus(submitted, { type: 'all' }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0
  })
  const searchResult = searching ? knowledge.data : undefined
  const searchFailed = searching && knowledge.isError
  const notReady = searchFailed && knowledge.error.message.endsWith('RETRIEVAL_NOT_READY')
  const searchNotice = searchFailed
    ? t(notReady ? 'palette.notReady' : 'palette.searchFailed')
    : searchResult?.searchNotice ??
      (searchResult && searchResult.hits.length === 0
        ? t('palette.noKnowledge')
        : searching && knowledge.isPending
          ? t('palette.searching')
          : null)
  const { data: notes = [] } = useNotes({ search: q, sort: 'edited' })
  const createNote = useCreateNote()

  const updateInput = (value: string) => {
    setQ(value)
    setSubmitted('')
  }
  const run = (fn: () => void) => () => {
    setPaletteOpen(false)
    updateInput('')
    fn()
  }
  const openHit = (hit: KnowledgeSearchResult['hits'][number]) => {
    // A selected passage can span several reader segments. Use its verified
    // original location when it has no single reader segment to open.
    const target = hit.parentType === 'source' && !hit.ownerId && !hit.locator ? citedOriginalTarget(hit) : null
    if (target?.location.kind === 'text' && target.location.precision === 'exact') {
      setOriginal({ ...target, title: hit.title })
    } else {
      openLocalEvidence(hit, hit.text)
    }
  }

  if (original) {
    const close = () => setOriginal(null)
    return (
      <D.Root key="search-original" open onOpenChange={(open) => !open && close()}>
        <D.Portal>
          <D.Overlay />
          <D.Content
            placement="center"
            data-testid="search-hit-original"
            className="h-[min(85vh,800px)] w-[min(92vw,960px)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden p-4"
          >
            <D.Title className="truncate">{original.title || t('common.untitled')}</D.Title>
            <D.Description className="sr-only">{t('chat.citedOriginal')}</D.Description>
            <SourceComparison ref={original.ref} location={original.location} initialView="original" onReturn={close} returnLabel={t('common.close')} />
          </D.Content>
        </D.Portal>
      </D.Root>
    )
  }

  return (
    <D.Root open={paletteOpen} onOpenChange={(o) => (setPaletteOpen(o), o || updateInput(''))}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/20 backdrop-blur-[2px] data-[state=open]:animate-[fade-in_140ms_ease-out]" />
        <D.Content data-ui-overlay="command" className="fixed top-[19%] left-1/2 z-50 w-[min(92vw,620px)] -translate-x-1/2 overflow-hidden rounded-2xl border border-border bg-surface shadow-float outline-none data-[state=open]:animate-[pop-in_160ms_ease-out]">
          <D.Title className="sr-only">{t('nav.search')}</D.Title>
          <D.Description className="sr-only">{t('palette.placeholder')}</D.Description>
          {/* 笔记检索由数据库完成，关闭 cmdk 自带过滤 */}
          <Command shouldFilter={false} loop>
            <div className="flex items-center gap-3 border-b border-border px-4">
              <Command.Input
                value={q}
                onValueChange={updateInput}
                placeholder={t('palette.placeholder')}
                className="h-14 flex-1 bg-transparent text-md text-fg outline-none placeholder:text-subtle"
              />
              <Kbd>Esc</Kbd>
            </div>
            <Command.List className="max-h-[min(420px,50vh)] overflow-y-auto p-2">
              <Command.Empty className="py-10 text-center text-sm text-subtle">{t('palette.empty')}</Command.Empty>
              {query && (
                <Command.Group
                  heading={t('palette.knowledge')}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:text-subtle"
                >
                  {!searching && (
                    <Command.Item value="search-knowledge" className={itemCls} onSelect={() => setSubmitted(query)}>
                      <Search />
                      <span className="truncate">{t('palette.searchKnowledge', { query })}</span>
                    </Command.Item>
                  )}
                  {searchNotice && (
                    <p role="status" className="px-3 py-2 text-xs text-muted">
                      {searchNotice}
                    </p>
                  )}
                  {searchResult?.hits.map((hit, index) => {
                    const key = `knowledge-${hit.parentType}-${hit.parentId}-${hit.evidence?.unitId ?? hit.ownerId}-${index}`
                    return (
                      <Command.Item
                        key={key}
                        value={key}
                        className={cn(itemCls, 'h-auto items-start py-2 [&_svg]:mt-0.5')}
                        onSelect={run(() => openHit(hit))}
                      >
                        {hit.parentType === 'note' ? <NotebookText /> : <FileText />}
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{hit.title || t('common.untitled')}</span>
                          <span className="line-clamp-2 text-xs text-muted">{hit.text}</span>
                        </span>
                      </Command.Item>
                    )
                  })}
                  {(notReady || searchResult?.availability === 'partial') && (
                    <Command.Item
                      value="review-knowledge-sources"
                      className={itemCls}
                      onSelect={run(() => void useApp.getState().openSettings({ tab: 'knowledge-health', location: { tab: 'overview' } }))}
                    >
                      <Library />
                      <span>{t('palette.reviewSources')}</span>
                    </Command.Item>
                  )}
                  {searchFailed && !notReady && (
                    <Command.Item value="retry-knowledge-search" className={itemCls} onSelect={() => void knowledge.refetch()}>
                      <Search />
                      <span>{t('palette.retrySearch')}</span>
                    </Command.Item>
                  )}
                </Command.Group>
              )}
              {!q && (
                <Command.Group
                  heading={t('palette.actions')}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:text-subtle"
                >
                  <Command.Item className={itemCls} onSelect={run(requestPhoneUpload)}>
                    {t('capture.phone')}
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => void createNote())}>
                    <PenLine />
                    <span className="flex-1">{t('notes.new')}</span>
                    <Kbd>{modKey}N</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setView('today'))}>
                    <Sun />
                    <span className="flex-1">{t('nav.today')}</span>
                    <Kbd>{modKey}9</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setView('chat'))}>
                    <Sparkles />
                    <span className="flex-1">{t('nav.assistant')}</span>
                    <Kbd>{modKey}3</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => openNote(null))}>
                    <Home />
                    <span className="flex-1">{t('nav.notes')}</span>
                    <Kbd>{modKey}1</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setView('library'))}>
                    <Library />
                    <span className="flex-1">{t('nav.library')}</span>
                    <Kbd>{modKey}2</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setView('review'))}>
                    <Layers />
                    <span className="flex-1">{t('nav.review')}</span>
                    <Kbd>{modKey}4</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => useApp.getState().goNav('calendar'))}>
                    <CalendarDays /><span className="flex-1">{t('plan.calendar')}</span>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => useApp.getState().goNav('goals'))}>
                    <Target />
                    <span className="flex-1">{t('nav.goals')}</span>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => useApp.getState().goNav('advisor'))}>
                    <Scale />
                    <span className="flex-1">{t('nav.advisor')}</span>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => useApp.getState().openUsage())}>
                    <BarChart3 />
                    <span className="flex-1">{t('spend.dash.title')}</span>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setView('reflect'))}>
                    <Sprout />
                    <span className="flex-1">{t('nav.reflect')}</span>
                    <Kbd>{modKey}5</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => useApp.getState().openGraph(null))}>
                    <Network />
                    <span className="flex-1">{t('nav.graph')}</span>
                    <Kbd>{modKey}6</Kbd>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setView('trash'))}>
                    <Trash2 />
                    <span className="flex-1">{t('nav.trash')}</span>
                  </Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => setSettingsOpen(true))}>
                    <Settings />
                    <span className="flex-1">{t('nav.settings')}</span>
                    <Kbd>{modKey},</Kbd>
                  </Command.Item>
                </Command.Group>
              )}
              {USAGE_WORDS.some((w) => w.includes(q.trim().toLowerCase()) || q.trim().toLowerCase().includes(w)) && q.trim() && (
                <Command.Group
                  heading={t('palette.actions')}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:text-subtle"
                >
                  <Command.Item value="usage-dashboard" className={itemCls} onSelect={run(() => useApp.getState().openUsage())}>
                    <BarChart3 />
                    <span className="flex-1">{t('spend.dash.title')}</span>
                  </Command.Item>
                </Command.Group>
              )}
              {q.trim().length >= 2 && (
                <Command.Group
                  heading={t('palette.actions')}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:text-subtle"
                >
                  {/* 输入一个概念，直接开始费曼练习（value 带上输入，保证总是匹配） */}
                  <Command.Item
                    value={`feynman ${q}`}
                    className={itemCls}
                    onSelect={run(() => useApp.getState().startFeynman({ concept: q.trim() }))}
                  >
                    <GraduationCap />
                    <span className="flex-1 truncate">{t('feynman.paletteItem', { concept: q.trim() })}</span>
                  </Command.Item>
                </Command.Group>
              )}
              {q.trim() && (
                <Command.Group
                  heading={t('browser.title')}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:text-subtle"
                >
                  <Command.Item value={`browser ${q}`} className={itemCls} onSelect={run(() => useApp.getState().openBrowser(q.trim()))}>
                    <Globe />
                    <span className="flex-1 truncate">
                      {/^(https?:\/\/|[\w-]+(\.[\w-]+)+(\/|$))/i.test(q.trim())
                        ? t('browser.paletteOpen', { url: q.trim() })
                        : t('browser.paletteSearch', { q: q.trim() })}
                    </span>
                  </Command.Item>
                </Command.Group>
              )}
              {notes.length > 0 && (
                <Command.Group
                  heading={t('palette.notes')}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:text-subtle"
                >
                  {notes.slice(0, 30).map((n) => (
                    <Command.Item key={n.id} value={n.id} className={itemCls} onSelect={run(() => openNote(n.id))}>
                      <NotebookText />
                      <span className="truncate">{n.title || t('common.untitled')}</span>
                      <span className="ml-auto max-w-[45%] truncate text-xs text-subtle">{n.excerpt}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}
