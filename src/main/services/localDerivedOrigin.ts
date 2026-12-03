import type { LensOrigin } from '@shared/lens'

/** Preserve old producer metadata without exposing internal provenance to UI. */
export function derivedOriginRecord(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : { legacyOrigin: raw }
  } catch {
    return { legacyOrigin: raw }
  }
}
export function publicLensOrigin(raw: string | null): LensOrigin | null {
  const value = derivedOriginRecord(raw)
  return typeof value.sourceId === 'string' &&
    typeof value.derivationId === 'string' &&
    typeof value.itemId === 'string' &&
    typeof value.t === 'number'
    ? { derivationId: value.derivationId, itemId: value.itemId, sourceId: value.sourceId, t: value.t }
    : null
}
