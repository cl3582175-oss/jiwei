import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FileStack, FolderOpen, Loader2, RefreshCw, X } from 'lucide-react'
import { toast } from 'sonner'
import type { DocumentComponentEngine } from '@shared/documentComponents'
import { Button } from '@/components/ui/button'
import { api, formatBytes } from '@/lib/utils'
import { createDocumentComponentActions, documentComponentErrorCode, watchDocumentComponentJobs } from './documentComponentActions'

export function DocumentComponentSettings() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const jobs = useRef(new Set<string>())
  const [busy, setBusy] = useState<DocumentComponentEngine | 'cancel' | null>(null)
  const query = useQuery({
    queryKey: ['document-components'],
    async queryFn() {
      const result = await api.documentComponents.status()
      if (!result.ok) throw new Error(result.reasonCode)
      return result.data
    },
    staleTime: Infinity,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false
  })
  useEffect(() => {
    for (const component of query.data?.components ?? []) if (component.job) jobs.current.add(component.job.id)
  }, [query.data])
  useEffect(
    () =>
      watchDocumentComponentJobs(
        (changed) => window.jiweiEvents.on('jobs:changed', changed),
        () => jobs.current,
        () => {
          void qc.invalidateQueries({ queryKey: ['document-components'] })
        }
      ),
    [qc]
  )
  const actions = createDocumentComponentActions(api.documentComponents, {
    changed: () => {
      void qc.invalidateQueries({ queryKey: ['document-components'] })
    },
    queued: (id) => {
      jobs.current.add(id)
    },
    error: (code) => {
      toast.error(t(`documentComponents.errors.${code}`))
    }
  })
  const install = async (engine: DocumentComponentEngine): Promise<void> => {
    setBusy(engine)
    try {
      await actions.install(engine)
    } finally {
      setBusy(null)
    }
  }
  const cancel = async (id: string): Promise<void> => {
    setBusy('cancel')
    try {
      await actions.cancel(id)
    } finally {
      setBusy(null)
    }
  }
  const active =
    !!busy || !!query.data?.components.some((component) => component.job && ['queued', 'running'].includes(component.job.status))
  return (
    <section className="space-y-3" data-testid="document-component-settings" aria-labelledby="document-component-title">
      <h4 id="document-component-title" className="flex items-center gap-2 text-sm font-medium text-fg">
        <FileStack className="size-4 text-accent" aria-hidden="true" />
        {t('documentComponents.title')}
      </h4>
      <p className="text-xs leading-relaxed text-muted">{t('documentComponents.description')}</p>
      <div className="space-y-4 rounded-xl border border-border bg-surface p-4">
        {query.data?.components.map((component) => {
          const name = t(`documentComponents.${component.engine}`),
            installing = component.job && ['queued', 'running'].includes(component.job.status)
          return (
            <div key={component.engine} className="space-y-2" data-testid={`document-component-${component.engine}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <span className="font-medium text-fg">{name}</span>
                <span className="text-muted">{formatBytes(component.bytes)}</span>
              </div>
              <p className="break-all text-2xs text-subtle">{component.profileId}</p>
              <p className="text-xs text-fg" role="status">
                {t(`documentComponents.${component.state}`)}
              </p>
              {component.reasonCode && component.state !== 'missing' ? (
                <p className="text-2xs text-muted">{t(`documentComponents.errors.${component.reasonCode}`)}</p>
              ) : null}
              {component.job ? (
                <p className="text-2xs text-muted" role="status">
                  {t('documentComponents.job', { status: t(`documentComponents.${component.job.status}`) })}
                  {component.job.reasonCode ? ` · ${t(`documentComponents.errors.${component.job.reasonCode}`)}` : ''}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={active || query.isFetching || !component.installAllowed}
                  aria-label={t('documentComponents.installFor', { engine: name })}
                  onClick={() => void install(component.engine)}
                >
                  {busy === component.engine ? <Loader2 className="animate-spin" aria-hidden="true" /> : <FolderOpen aria-hidden="true" />}
                  {t(busy === component.engine ? 'documentComponents.selecting' : 'documentComponents.install')}
                </Button>
                {installing ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!busy}
                    aria-label={t('documentComponents.cancelFor', { engine: name })}
                    onClick={() => void cancel(component.job!.id)}
                  >
                    <X aria-hidden="true" />
                    {t('documentComponents.cancel')}
                  </Button>
                ) : null}
              </div>
              {component.installBlockedReason && component.installBlockedReason !== 'RESOURCE_ALREADY_INSTALLED' ? (
                <p className="text-2xs text-muted">{t(`documentComponents.errors.${component.installBlockedReason}`)}</p>
              ) : null}
            </div>
          )
        })}
        {query.error ? (
          <p className="text-xs text-danger" role="alert">
            {t(`documentComponents.errors.${documentComponentErrorCode(query.error)}`)}
          </p>
        ) : null}
        {query.isPending ? (
          <p className="flex items-center gap-2 text-xs text-muted" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {t('documentComponents.checking')}
          </p>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          disabled={active || query.isFetching}
          onClick={() => void qc.invalidateQueries({ queryKey: ['document-components'] })}
        >
          <RefreshCw className={query.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
          {t('documentComponents.refresh')}
        </Button>
        <p className="text-2xs leading-relaxed text-subtle">{t('documentComponents.qualification')}</p>
        <p className="text-2xs leading-relaxed text-muted">{t('documentComponents.indexing')}</p>
      </div>
    </section>
  )
}
