import { useState, useSyncExternalStore } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { OcrRegionRectsSchema } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import type { ParsingDraftOwner, OcrRegionFieldInput } from './parsingDraft'
import type { ParsingNode, parsingAnchor } from './parsingModel'
import type { ParsingEditorMessages } from './messages'

export function OcrRegionEditor({
  node,
  anchor,
  owner,
  disabled,
  m
}: {
  node: ParsingNode
  anchor: Awaited<ReturnType<typeof parsingAnchor>>
  owner: ParsingDraftOwner
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const state = useSyncExternalStore(owner.subscribe, owner.getSnapshot),
    [error, setError] = useState(false),
    existing = state.patches.find(
      (patch): patch is Extract<HealthPatch, { type: 'ocr_region' }> => patch.type === 'ocr_region' && patch.unitRef.unitId === node.id
    ),
    stored = node.ocrRegionOverride?.rects ?? null,
    current = existing ? existing.rects : stored,
    machine = node.nativeRefs.flatMap((span) => (span.location.kind === 'page' ? (span.location.rects ?? []) : [])),
    initialRects = current ??
      OcrRegionRectsSchema.safeParse(machine).data ?? [{ x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' as const }],
    initial: OcrRegionFieldInput = initialRects.map(({ x, y, width, height }) => ({
      x: String(x),
      y: String(y),
      width: String(width),
      height: String(height)
    })),
    identity = JSON.stringify([existing?.operationId ?? null, current]),
    input = owner.readOcrRegionInput(node.id, identity, initial),
    staged = JSON.stringify(input) !== JSON.stringify(initial),
    pageRef = node.nativeRefs.find(
      (span) =>
        span.view === anchor.span.view &&
        span.location.kind === 'page' &&
        span.location.validationStatus === 'verified' &&
        ['unit', 'exact'].includes(span.location.precision) &&
        span.location.page === node.ocrPageFrame?.page &&
        !span.location.rects?.length
    ),
    unavailable = !node.ocrPageFrame || !pageRef,
    blocked = disabled || state.pending || state.invalidated || unavailable
  const update = (next: OcrRegionFieldInput) => {
    setError(false)
    owner.updateOcrRegionInput(node.id, identity, next)
  }
  const replace = (rects: Extract<HealthPatch, { type: 'ocr_region' }>['rects']) => {
    if (blocked || !node.ocrPageFrame || !pageRef) return
    setError(false)
    owner.replace(
      (patch) => patch.type === 'ocr_region' && patch.unitRef.unitId === node.id,
      JSON.stringify(rects) === JSON.stringify(stored)
        ? null
        : {
            type: 'ocr_region',
            operationId: uuidv7(),
            baseRevisionId: anchor.span.revisionId,
            anchor: anchor.span,
            beforeHash: anchor.beforeHash,
            unitRef: anchor.span,
            pageRef,
            frame: node.ocrPageFrame,
            beforeRects: stored,
            rects,
            reason: 'HUMAN_REGION_CORRECTION'
          }
    )
  }
  const apply = () => {
    const parsed = OcrRegionRectsSchema.safeParse(
      input.map((rect) => ({
        x: rect.x.trim() ? Number(rect.x) : NaN,
        y: rect.y.trim() ? Number(rect.y) : NaN,
        width: rect.width.trim() ? Number(rect.width) : NaN,
        height: rect.height.trim() ? Number(rect.height) : NaN,
        coordinateSystem: 'normalized'
      }))
    )
    if (!parsed.success) setError(true)
    else replace(parsed.data)
  }
  return (
    <details data-testid="health-ocr-region-editor">
      <summary>{m.ocrRegions}</summary>
      <FieldGroup>
        <p>{m.ocrRegionsHelp}</p>
        <Badge variant="secondary">{existing ? m.working : node.ocrRegionOverride ? m.humanRegion : m.machine}</Badge>
        {unavailable && <p role="status">{m.ocrFrameUnavailable}</p>}
        <p>
          {m.beforeValue}: {JSON.stringify(stored)}
        </p>
        {input.map((rect, index) => (
          <div key={index} className="flex flex-wrap gap-2" data-ocr-region-row={index}>
            {(['x', 'y', 'width', 'height'] as const).map((field) => (
              <Field key={field} data-invalid={error || undefined}>
                <FieldLabel htmlFor={`health-ocr-region-${index}-${field}`}>
                  {m[field]} · {index + 1}
                </FieldLabel>
                <Input
                  id={`health-ocr-region-${index}-${field}`}
                  type="number"
                  min="0"
                  max="1"
                  step="0.001"
                  value={rect[field]}
                  disabled={blocked}
                  aria-invalid={error}
                  onChange={(event) => update(input.map((value, at) => (at === index ? { ...value, [field]: event.target.value } : value)))}
                />
              </Field>
            ))}
            <Button
              variant="secondary"
              disabled={blocked || input.length <= 1}
              onClick={() => update(input.filter((_, at) => at !== index))}
            >
              {m.removeRegion}
            </Button>
          </div>
        ))}
        {error && <p role="alert">{m.invalidRegion}</p>}
        {staged && (
          <p role="status">
            {m.pending} · {m.apply}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={blocked || input.length >= 200}
            onClick={() => update([...input, { x: '0', y: '0', width: '1', height: '1' }])}
          >
            {m.addRegion}
          </Button>
          <Button data-testid="health-ocr-region-apply" disabled={blocked} onClick={apply}>
            {m.apply}
          </Button>
          <Button data-testid="health-ocr-region-clear" variant="secondary" disabled={blocked || !current} onClick={() => replace(null)}>
            {m.clearRegion}
          </Button>
        </div>
      </FieldGroup>
    </details>
  )
}
