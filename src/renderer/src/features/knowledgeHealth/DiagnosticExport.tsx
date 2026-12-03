import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ExportResult } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/shadcn-button'
import { healthLocation } from './location'
import { useParsingAction } from './parsingQueries'
import { TechnicalDetails } from './TechnicalDetails'
import { useHealthText } from './useHealthText'

type Input = HealthInput<'export'>
type Mode = NonNullable<Input['mode']>
type Preview = Extract<ExportResult, { state: 'preview' }>
type Receipt = Exclude<ExportResult, Preview>
type Props = {
  vaultId: string
  target: Input['targetRef']
  advanced: boolean
  allowEvidence?: boolean
}

export function DiagnosticExport(props: Props) {
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    scope = health.session.scope,
    currentScope = scope.type === 'current' || (scope.type === 'vault' && scope.vaultId === props.vaultId)
  if (health.vaultId !== props.vaultId || !currentScope) return null
  if (props.target.type === 'source' && props.target.ref.vaultId !== props.vaultId) return null
  return (
    <OwnedDiagnosticExport
      key={JSON.stringify([health.authorityGeneration, props.vaultId, props.target, props.advanced, props.allowEvidence])}
      {...props}
    />
  )
}

function OwnedDiagnosticExport({ vaultId, target, advanced, allowEvidence }: Props) {
  const text = useHealthText('diagnosticExport'),
    errorText = useHealthText('diagnosticExport', 'errors.general'),
    action = useParsingAction(),
    [pending, setPending] = useState<{ value: Preview; idempotencyKey: string } | null>(null),
    [receipt, setReceipt] = useState<Receipt | null>(null),
    [fault, setFault] = useState<string | null>(null)
  useEffect(
    () =>
      window.jiweiEvents.on('knowledge:invalidated', () => {
        setPending(null)
        setReceipt(null)
        setFault(null)
      }),
    []
  )
  const prepare = async (mode: Mode) => {
    if (action.busy) return
    setPending(null)
    setReceipt(null)
    setFault(null)
    const owner = healthLocation.captureReadOwner(),
      value = await action.run(() => window.jiwei.knowledgeHealth.export({ vaultId, targetRef: target, mode, phase: { type: 'preview' } }))
    if (!value || !owner.isCurrent()) return
    if (value.state !== 'preview' || value.mode !== mode || value.preview.vaultId !== vaultId) {
      setFault('STALE_PREVIEW')
      return
    }
    setPending({ value, idempotencyKey: crypto.randomUUID() })
  }
  const confirm = async () => {
    if (!pending || action.busy) return
    const { mode, preview } = pending.value
    if (Date.now() >= preview.expiresAt) {
      setPending(null)
      setFault('STALE_PREVIEW')
      return
    }
    const owner = healthLocation.captureReadOwner(),
      result = await action.run(() =>
        window.jiwei.knowledgeHealth.export({
          vaultId,
          targetRef: target,
          mode,
          phase: { type: 'confirm', previewToken: preview.previewToken, idempotencyKey: pending.idempotencyKey }
        })
      )
    if (!result || !owner.isCurrent()) return
    setPending(null)
    if (result.state === 'preview' || (result.state === 'exported' && result.mode !== mode)) setFault('STALE_PREVIEW')
    else setReceipt(result)
  }
  const failure = fault ?? action.error
  return (
    <section aria-label={text('title')} data-testid="health-diagnostic-export" className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={action.busy} onClick={() => void prepare('safe_summary')}>
          {text('previewSummary')}
        </Button>
        {allowEvidence && advanced && target.type === 'source' && (
          <Button variant="outline" disabled={action.busy} onClick={() => void prepare('full_authorized_evidence')}>
            {text('previewEvidence')}
          </Button>
        )}
      </div>
      {pending && (
        <div data-testid="health-diagnostic-export-preview" className="flex flex-col gap-2 rounded-md border p-3">
          <p>
            {pending.value.mode === 'safe_summary'
              ? text('summaryContents')
              : text('evidenceContents', { count: pending.value.evidenceCount })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={action.busy} onClick={() => void confirm()}>
              {text('chooseDestination')}
            </Button>
            <Button variant="ghost" disabled={action.busy} onClick={() => setPending(null)}>
              {text('closePreview')}
            </Button>
          </div>
        </div>
      )}
      {action.busy && <p role="status">{text('working')}</p>}
      {failure && (
        <Alert variant="destructive">
          <AlertDescription>{errorText(`errors.${failure}`)}</AlertDescription>
          {advanced && <TechnicalDetails>{failure}</TechnicalDetails>}
        </Alert>
      )}
      {receipt?.state === 'canceled' && <p role="status">{text('canceled')}</p>}
      {receipt?.state === 'exported' && (
        <div>
          <p role="status" className="break-words">
            {text('saved', { fileName: receipt.fileName })}
          </p>
          {advanced && <TechnicalDetails>{receipt.auditId}</TechnicalDetails>}
        </div>
      )}
    </section>
  )
}
