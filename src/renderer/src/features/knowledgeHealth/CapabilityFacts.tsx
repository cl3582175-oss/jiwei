import type { SourceCapabilities } from '@shared/knowledgeHealth'
import { Badge } from '@/components/ui/badge'
import { capabilityStatus, capabilitySummary } from './nativeRisk'

export function CapabilityFacts({
  capabilities,
  text,
  reason,
  advanced,
  compact = false
}: {
  capabilities: SourceCapabilities
  text: (key: string) => string
  reason: (code: string | null | undefined) => string
  advanced: boolean
  compact?: boolean
}) {
  const facts = (
    <dl className="grid gap-2 text-xs sm:grid-cols-2" data-testid="health-capability-facts">
      {(['parse', 'preview', 'locate', 'edit'] as const).map((kind) => {
        const value = capabilities[kind]
        return (
          <div key={kind} data-capability={kind}>
            <dt className="font-medium">{text(`cap${kind[0].toUpperCase()}${kind.slice(1)}`)}</dt>
            <dd className="whitespace-normal break-words">
              {text(capabilityStatus(value))}
              {value.status !== 'supported' && (
                <>
                  <span className="block text-muted-foreground">{reason(value.reasonCode)}</span>
                  {advanced && (
                    <details className="break-all text-muted-foreground">
                      <summary>{text('technicalDetails')}</summary>
                      {value.reasonCode}
                    </details>
                  )}
                </>
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
  return compact ? (
    <details className="mt-2 whitespace-normal text-xs">
      <summary>{text(capabilitySummary(capabilities))}</summary>
      {facts}
    </details>
  ) : (
    <section aria-label={text('capabilities')} className="flex flex-col gap-2">
      <h3>{text('capabilities')}</h3>
      <Badge variant="outline" className="self-start">
        {text(capabilitySummary(capabilities))}
      </Badge>
      {facts}
    </section>
  )
}
