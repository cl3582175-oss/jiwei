import { z } from 'zod'
import { AnnotationSelectorSchema } from './schemas'
import { DomainIdSchema, SourceLocationSchema } from './ragCore'
import type { Segment } from './types'

/** Reuse annotation selectors for transient navigation and persisted links. */
export const SourceSelectorSchema = AnnotationSelectorSchema.extend({ pageEnd: z.number().int().min(1).optional() })
  .refine((v) => v.pageEnd === undefined || (v.page !== undefined && v.pageEnd >= v.page), 'Page range must be ordered')
  .refine((v) => v.start === undefined || v.end === undefined || v.start <= v.end, 'Text range must be ordered')
  .refine((v) => v.t === undefined || v.t[0] <= v.t[1], 'Media range must be ordered')
export type SourceSelector = z.infer<typeof SourceSelectorSchema>

/** A coordinate projection only; the reader must attest revision ownership/currentness first.
 * No generic URL reader has that attestation. Never use this as historical evidence validation.
 */
export function nativeSourceSelector(
  value: unknown,
  attestedRevisionId: unknown
): { status: 'available'; selector: SourceSelector } | { status: 'unavailable'; reasonCode: string } {
  const parsed = SourceLocationSchema.safeParse(value)
  if (!parsed.success) return { status: 'unavailable', reasonCode: 'INVALID_NATIVE_LOCATION' }
  const location = parsed.data
  if (!DomainIdSchema.safeParse(attestedRevisionId).success || attestedRevisionId !== location.revisionId)
    return { status: 'unavailable', reasonCode: 'REVISION_NOT_ATTESTED' }
  if (location.validationStatus !== 'verified' || (location.precision !== 'exact' && location.precision !== 'unit'))
    return { status: 'unavailable', reasonCode: 'LOCATION_NOT_VERIFIED' }
  if (location.kind === 'page')
    return {
      status: 'available',
      selector: { page: location.page, ...(location.pageEnd !== undefined ? { pageEnd: location.pageEnd } : {}) }
    }
  if (location.kind === 'media') return { status: 'available', selector: { t: [location.startMs / 1000, location.endMs / 1000] } }
  return { status: 'unavailable', reasonCode: 'NATIVE_VIEWER_UNAVAILABLE' }
}

// Native targets must never be stripped into plausible legacy coordinates. Generic
// navigation has no current revision attestation, even if a URL claims verified.
const isNativeTarget = (value: object): boolean => 'kind' in value || 'revisionId' in value

export function hasSourceSelector(selector: SourceSelector): boolean {
  return !!(
    selector.ownerId ||
    selector.quote ||
    selector.page ||
    selector.t ||
    selector.rects?.length ||
    (selector.start !== undefined && selector.end !== undefined)
  )
}

/** Preserve legacy units while rejecting partial matches such as t=1,-2 → t=1,1. */
function legacyLocatorFields(value: string): Pick<SourceSelector, 'page' | 't'> | undefined {
  const page = /^page=(\d+)$/.exec(value)
  const time = /^t=((?:\d+(?:\.\d*)?|\.\d+))(?:,((?:\d+(?:\.\d*)?|\.\d+)))?$/.exec(value)
  const fields = page ? { page: Number(page[1]) } : time ? { t: [Number(time[1]), Number(time[2] ?? time[1])] } : null
  if (!fields) return /^(?:page|t)=/.test(value) ? undefined : {}
  const parsed = SourceSelectorSchema.safeParse(fields)
  return parsed.success ? parsed.data : undefined
}

function parseLegacySourceSelector(value: unknown): SourceSelector | undefined {
  try {
    const raw = typeof value === 'string' ? JSON.parse(value) : value
    if (!raw || typeof raw !== 'object' || isNativeTarget(raw)) return undefined
    const locator = typeof raw.value === 'string' ? legacyLocatorFields(raw.value) : {}
    if (!locator) return undefined
    const parsed = SourceSelectorSchema.safeParse({
      ...raw,
      ...locator,
      ...(typeof raw.exact === 'string' && !raw.quote ? { quote: raw.exact } : {})
    })
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function readSourceSelector(value: unknown): SourceSelector | undefined {
  const selector = parseLegacySourceSelector(value)
  return selector && hasSourceSelector(selector) ? selector : undefined
}

export function selectorOfSegment(segment: Segment): SourceSelector {
  const value = typeof segment.locator.value === 'string' ? segment.locator.value : null
  return {
    ownerId: segment.id,
    // The citation's evidence preview, rather than a fabricated model quotation.
    ...(segment.text ? { quote: segment.text.slice(0, 280) } : {}),
    ...(value ? legacyLocatorFields(value) : {}),
    ...(typeof segment.locator.page === 'number' ? { page: segment.locator.page } : {}),
    ...(typeof segment.locator.pageEnd === 'number' ? { pageEnd: segment.locator.pageEnd } : {})
  }
}

export function selectorFromParams(q: URLSearchParams): SourceSelector {
  const raw = q.get('target')
  if (raw && raw.length <= 32000) {
    try {
      const target: unknown = JSON.parse(raw)
      if (target && typeof target === 'object' && isNativeTarget(target)) return {}
      const parsed = parseLegacySourceSelector(target)
      if (parsed) return parsed
    } catch {
      /* Legacy query parameters below remain usable. */
    }
  }
  const number = (name: string) => (q.has(name) ? (q.get(name)!.trim() ? Number(q.get(name)) : NaN) : undefined)
  const timeParts = q.get('t')?.split(',')
  if (timeParts && (timeParts.length > 2 || timeParts.some((part) => !part.trim()))) return {}
  const time = timeParts?.map(Number)
  const parsed = SourceSelectorSchema.safeParse({
    ownerId: q.get('seg') ?? undefined,
    page: number('page'),
    pageEnd: number('pageEnd'),
    quote: q.get('quote') ?? undefined,
    prefix: q.get('prefix') ?? undefined,
    suffix: q.get('suffix') ?? undefined,
    start: number('start'),
    end: number('end'),
    t: time ? [time[0], time[1] ?? time[0]] : undefined
  })
  return parsed.success ? parsed.data : {}
}

export function selectorLocator(selector: SourceSelector): string | null {
  if (!SourceSelectorSchema.safeParse(selector).success) return null
  return selector.page ? `page=${selector.page}` : selector.t ? `t=${selector.t.join(',')}` : null
}
