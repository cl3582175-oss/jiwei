import type { NativeDocumentPayload, NativeLocation } from '../parsers/nativeDocument'

export const PREVIOUS_DOCX_JUDGE_REFERENCE_LAYOUT = 'docx-field-rows-v1'
export const DOCX_JUDGE_REFERENCE_LAYOUT = 'docx-field-rows-v2'
export type DocxJudgeReferenceLayout = typeof DOCX_JUDGE_REFERENCE_LAYOUT | typeof PREVIOUS_DOCX_JUDGE_REFERENCE_LAYOUT

function fieldPathForWholeUnit(location: NativeLocation, text: string | null) {
  if (location.kind !== 'field') return null
  const { kind: _kind, fieldPath, start, end, precision, validationStatus, ...other } = location
  return start === 0 &&
    precision === 'unit' &&
    validationStatus === 'verified' &&
    Object.keys(other).length === 0 &&
    end === [...(text ?? '')].length
    ? fieldPath
    : null
}

/** Encode the same DOCX node fields with shared column names and implicit defaults. */
export function encodeDocxJudgeReference(native: NativeDocumentPayload, layout: DocxJudgeReferenceLayout): string {
  const usePathNames = layout === DOCX_JUDGE_REFERENCE_LAYOUT
  const pathNames = new Map<string, number>()
  const nodes = native.nodes.map(({ key, text, location, locations, issues, unavailable, cell, field }) => {
    const path = fieldPathForWholeUnit(location, text)
    const derivedKey = path && path[0] + '#' + JSON.stringify(path.slice(1))
    const encodedPath = usePathNames
      ? path?.map((part) => {
          if (typeof part === 'number') return part
          const existing = pathNames.get(part)
          if (existing !== undefined) return existing
          // Native XML ordinals are non-negative. Negative values name shared strings.
          const index = -1 - pathNames.size
          pathNames.set(part, index)
          return index
        })
      : path
    return [
      key === derivedKey ? null : key,
      text,
      encodedPath ?? location,
      locations ?? null,
      issues,
      unavailable ?? null,
      cell ?? null,
      field ?? null
    ]
  })
  return JSON.stringify({
    sourceHash: native.sourceHash,
    engine: native.engine,
    coverage: 'native_text_extraction_only',
    layout,
    nodeColumns: ['key', 'text', 'location', 'locations', 'issues', 'unavailable', 'cell', 'field'],
    ...(usePathNames ? { pathNames: [...pathNames.keys()] } : {}),
    nodes
  })
}
