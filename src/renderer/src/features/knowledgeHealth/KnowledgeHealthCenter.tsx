import { OverviewTab } from './OverviewTab'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { HealthLocationResult } from '@shared/knowledgeHealth'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { useTranslation } from 'react-i18next'
import { useHealthText } from './useHealthText'
import { Maximize2, Minimize2 } from 'lucide-react'
import { Button } from '@/components/ui/shadcn-button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { ParsingTab } from './ParsingTab'
import { RetrievalTab } from './RetrievalTab'
import { EvidenceTab } from './EvidenceTab'
import { EvaluationTab } from './EvaluationTab'
import { GovernanceTab } from './GovernanceTab'
import { healthLocation } from './location'

export const KNOWLEDGE_HEALTH_TABS = ['overview', 'parsing', 'retrieval', 'evidence', 'evaluation', 'governance'] as const
export type KnowledgeHealthTab = (typeof KNOWLEDGE_HEALTH_TABS)[number]
const isHealthTab = (value: string): value is KnowledgeHealthTab => KNOWLEDGE_HEALTH_TABS.some((tab) => tab === value)

/** Native Settings workspace. Panel producers consume the same per-vault metadata location. */
export function KnowledgeHealthCenter({
  tab,
  onTabChange,
  mode,
  onModeChange,
  notice,
  available,
  onRetry,
  saveState,
  expanded,
  onExpandedChange
}: {
  tab: KnowledgeHealthTab
  onTabChange: (tab: KnowledgeHealthTab) => Promise<boolean>
  mode: 'simple' | 'advanced'
  onModeChange: (mode: 'simple' | 'advanced') => Promise<boolean>
  notice: HealthLocationResult['notice'] | 'load_failed'
  available: boolean
  onRetry: () => void
  saveState: 'saving' | 'unsaved' | 'saved'
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
}) {
  const { t } = useTranslation(),
    draftText = useHealthText('draftRestore'),
    manual = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot).session
  const [overviewScroll, setOverviewScroll] = useState<HTMLDivElement | null>(null)
  const tabList = useRef<HTMLDivElement>(null)
  const tabToRefocus = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    if (saveState === 'saving') return
    const trigger = tabToRefocus.current
    tabToRefocus.current = null
    if (
      !trigger?.isConnected ||
      trigger.getAttribute('aria-selected') !== 'true' ||
      trigger.matches(':disabled') ||
      trigger.closest('[aria-hidden="true"], [inert]')
    )
      return
    const dialog = trigger.closest('[role="dialog"][data-state="open"]')
    if (dialog && (document.activeElement === dialog || document.activeElement === document.body)) {
      // Settings disables the form mid-save, which moves focus to the dialog.
      trigger.focus({ preventScroll: true })
    }
  }, [tab, saveState])
  return (
    <section
      className="knowledge-health-center flex min-h-0 min-w-0 flex-1 flex-col gap-4"
      data-testid="knowledge-health-center"
      data-location-save-state={available ? saveState : undefined}
      onFocusCapture={(event) => {
        const control = event.target
        if (!control.matches('button,input,textarea,select,summary,[role="checkbox"],[role="radio"]')) return
        // Native text entry may reveal only its caret. Keep the complete field
        // reachable inside the tab's scroll area after native focus scrolling.
        requestAnimationFrame(() => {
          if (!control.isConnected || document.activeElement !== control) return
          control.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          const panel = control.closest<HTMLElement>('[data-health-panel]')
          if (!panel) return
          for (const actions of panel.querySelectorAll<HTMLElement>('[data-health-sticky-actions]')) {
            if (actions.contains(control)) continue
            const field = control.getBoundingClientRect(),
              footer = actions.getBoundingClientRect(),
              viewport = panel.getBoundingClientRect()
            if (
              footer.top >= viewport.bottom ||
              footer.bottom <= viewport.top ||
              field.right <= footer.left ||
              field.left >= footer.right ||
              field.top >= footer.bottom ||
              field.bottom <= footer.top
            )
              continue
            // Sticky actions occupy visible space even though they do not clip
            // the scrollport. Use their actual wrapped height at this width.
            if (field.bottom + 8 > footer.top) panel.scrollTop += field.bottom + 8 - footer.top
          }
        })
      }}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 pr-8">
        <h2 className="font-serif text-[21px] font-semibold">{t('knowledgeHealth.title')}</h2>
        <ToggleGroup
          type="single"
          size="sm"
          value={mode}
          disabled={!available}
          aria-label={t('knowledgeHealth.mode')}
          onValueChange={(value) => {
            if (value === 'simple' || value === 'advanced') void onModeChange(value)
          }}
        >
          <ToggleGroupItem value="simple">{t('knowledgeHealth.simple')}</ToggleGroupItem>
          <ToggleGroupItem value="advanced">{t('knowledgeHealth.advanced')}</ToggleGroupItem>
        </ToggleGroup>
        {tab === 'parsing' ? (
          <p className="text-xs text-muted" role="status">
            {t('knowledgeHealth.autoExpanded')}
          </p>
        ) : (
          <Button size="sm" variant="secondary" aria-pressed={expanded} onClick={() => onExpandedChange(!expanded)}>
            {expanded ? <Minimize2 data-icon="inline-start" /> : <Maximize2 data-icon="inline-start" />}
            {t(expanded ? 'knowledgeHealth.collapse' : 'knowledgeHealth.expand')}
          </Button>
        )}
      </header>
      {notice && (
        <Alert>
          <AlertDescription>{t(`knowledgeHealth.locationNotices.${notice}`)}</AlertDescription>
          {notice === 'load_failed' && (
            <Button variant="secondary" size="sm" onClick={onRetry}>
              {t('knowledgeHealth.retryLocation')}
            </Button>
          )}
        </Alert>
      )}
      {manual.manualDraftLoadState === 'failed' ? (
        <Alert data-testid="manual-drafts-restore-failed">
          <AlertDescription>{draftText('loadFailed')}</AlertDescription>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              void healthLocation.loadManualDrafts().catch(() => {})
            }}
          >
            {t('knowledgeHealth.retryLocation')}
          </Button>
        </Alert>
      ) : manual.manualDraftNotice && (manual.manualDraftNotice.restored > 0 || manual.manualDraftNotice.unavailable > 0) ? (
        <p role="status" aria-live="polite" className="text-xs text-muted" data-testid="manual-drafts-restored">
          {draftText('restored', { restored: manual.manualDraftNotice.restored, unavailable: manual.manualDraftNotice.unavailable })}
        </p>
      ) : null}
      <Tabs
        value={tab}
        activationMode="manual"
        className="min-h-0 min-w-0 flex-1"
        onValueChange={(next) => {
          if (!isHealthTab(next) || next === tab) return
          const active = document.activeElement
          const trigger = active instanceof HTMLButtonElement && tabList.current?.contains(active) ? active : null
          tabToRefocus.current = trigger
          void onTabChange(next).then((changed) => {
            if (!changed && tabToRefocus.current === trigger) tabToRefocus.current = null
          })
        }}
      >
        <div className="shrink-0 overflow-x-auto pb-1">
          <TabsList ref={tabList} variant="line" className="knowledge-health-tabs" aria-label={t('knowledgeHealth.title')}>
            {KNOWLEDGE_HEALTH_TABS.map((id) => (
              <TabsTrigger
                key={id}
                value={id}
                disabled={!available}
                onFocus={(event) => {
                  // Scroll only this tab strip, never the Settings dialog or the underlying view.
                  const button = event.currentTarget
                  const strip = button.parentElement?.parentElement
                  if (!strip) return
                  const bounds = button.getBoundingClientRect()
                  const viewport = strip.getBoundingClientRect()
                  if (bounds.left < viewport.left) strip.scrollLeft -= viewport.left - bounds.left
                  else if (bounds.right > viewport.right) strip.scrollLeft += bounds.right - viewport.right
                }}
              >
                {t(`knowledgeHealth.tabs.${id}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {KNOWLEDGE_HEALTH_TABS.map((id) => (
          <TabsContent
            ref={id === 'overview' ? setOverviewScroll : undefined}
            key={id}
            value={id}
            className="min-h-0 overflow-y-auto"
            data-health-panel={id}
          >
            {id === 'overview' && available ? (
              <OverviewTab scrollElement={overviewScroll} />
            ) : id === 'parsing' && available ? (
              <ParsingTab advanced={mode === 'advanced'} />
            ) : id === 'retrieval' && available ? (
              <RetrievalTab advanced={mode === 'advanced'} />
            ) : id === 'evidence' && available ? (
              <EvidenceTab advanced={mode === 'advanced'} />
            ) : id === 'evaluation' && available ? (
              <EvaluationTab />
            ) : id === 'governance' && available ? (
              <GovernanceTab advanced={mode === 'advanced'} />
            ) : (
              <Empty role="status">
                <EmptyHeader>
                  <EmptyTitle>{t(id === 'overview' ? 'knowledgeHealth.unknown' : 'knowledgeHealth.unavailable')}</EmptyTitle>
                  <EmptyDescription>{t(`knowledgeHealth.${id}Description`)}</EmptyDescription>
                  <EmptyDescription>{t('knowledgeHealth.unavailableDescription')}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </section>
  )
}
