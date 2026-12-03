import { createHash } from 'node:crypto'
import { SourceLocationSchema, AuxiliaryMetadataSchema, SemanticUnitSchema, semanticUnitSourceSpans } from '@shared/ragCore'
import { nativeCellFieldNames, nativeCellFieldValues } from './nativeCellFields'
import { normalizeQuery } from './textNormalize'

export const LEXICAL_NORMALIZATION = 'width-ascii-case-v1'
export const LEXICAL_SERIALIZATION = 'chunk-fields-v3'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Search-only spelling. Evidence, native locations and original bytes never change. */
export const foldLexicalWidth = (text: string): string =>
  text.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ')
export const normalizeLexical = (text: string): string => normalizeQuery(foldLexicalWidth(text)).toLowerCase()

export interface ExactFacet {
  original: string
  normalized: string
  normalizationVersion: typeof LEXICAL_NORMALIZATION
}
function identifierRanges(folded: string): RegExpMatchArray[] {
  const standards = [...folded.matchAll(/[A-Za-z]+(?:\/[A-Za-z]+)?\s+\d[A-Za-z\d_/.-]*/g)].filter((m) => m[0].length >= 4)
  const matches = [...standards]
  for (const m of folded.matchAll(/[A-Za-z\d](?:[A-Za-z\d_/.-]*[A-Za-z\d])?/g)) {
    const id = m[0],
      mixed = /[A-Za-z]/.test(id) && /\d/.test(id)
    if (
      (id.length >= 4 || (id.length >= 3 && mixed)) &&
      /\d/.test(id) &&
      !standards.some((s) => m.index! >= s.index! && m.index! < s.index! + s[0].length)
    )
      matches.push(m)
  }
  return matches.sort((a, b) => a.index! - b.index!)
}
/** Quoted facets and business IDs are separate from ordinary language trigrams.
 * Width folding preserves offsets, so provenance retains the user's spelling. */
export function exactFacets(query: string): ExactFacet[] {
  const folded = foldLexicalWidth(query),
    matches: { index: number; original: string }[] = [],
    quoted: { start: number; end: number }[] = []
  for (const m of folded.matchAll(/「([^」]{2,60})」|『([^』]{2,60})』|“([^”]{2,60})”|"([^"]{2,60})"|《([^》]{2,60})》/gu)) {
    const text = m.slice(1).find((s) => s !== undefined)!
    matches.push({ index: m.index!, original: query.slice(m.index! + 1, m.index! + 1 + text.length) })
    quoted.push({ start: m.index!, end: m.index! + m[0].length })
  }
  const inQuote = (index: number) => quoted.some(({ start, end }) => index >= start && index < end)
  for (const m of identifierRanges(folded))
    if (!inQuote(m.index!)) matches.push({ index: m.index!, original: query.slice(m.index!, m.index! + m[0].length) })
  const facets = new Map<string, ExactFacet>()
  for (const m of matches.sort((a, b) => a.index - b.index)) {
    const normalized = normalizeLexical(m.original)
    if (!facets.has(normalized)) facets.set(normalized, { original: m.original, normalized, normalizationVersion: LEXICAL_NORMALIZATION })
  }
  return [...facets.values()]
}

/** Verify complete identifier components, never a trigram or substring equality. */
export function exactLexicalMatch(text: string, term: string): boolean {
  return exactNormalizedLexicalMatch(normalizeLexical(text), normalizeLexical(term))
}
/** Reuse a single normalization when checking several terms in one range.
 * Callers supply the same normalization as QueryPlan and exactLexicalMatch. */
export function exactNormalizedLexicalMatch(text: string, term: string): boolean {
  if (!term) return false
  if (!/[a-z\d]/.test(term)) return text.includes(term)
  for (let offset = text.indexOf(term); offset >= 0; offset = text.indexOf(term, offset + 1)) {
    const boundary = /[a-z\d_./-]/
    if ((!offset || !boundary.test(text[offset - 1])) && (!text[offset + term.length] || !boundary.test(text[offset + term.length])))
      return true
  }
  return false
}

export interface LexicalInput {
  text: string
  identifiers: string
  fields: string
  searchText: string
  exactFields: string[]
  headings: string
  inputHash: string
}
/** Canonical input for FTS and the scoped search fields stored at publication. */
export function serializeLexicalInput(
  version: string,
  body: string,
  auxiliary: string | null,
  owner: { unitId: string; revisionId: string }
): LexicalInput {
  if (!['chunk-body-v1', 'chunk-fields-v2', LEXICAL_SERIALIZATION].includes(version)) throw new Error('LEXICAL_SERIALIZATION_UNSUPPORTED')
  const fields: string[] = [],
    headings: string[] = []
  let navigation = false
  if (auxiliary !== null) {
    const metadata = JSON.parse(auxiliary)
    const unit = metadata?.unit
    navigation = version === LEXICAL_SERIALIZATION && unit?.projectionRole === 'navigation'
    if (metadata?.serializationVersion !== 'semantic-unit-v1') throw new Error('SEMANTIC_UNIT_VERSION_UNSUPPORTED')
    if (unit?.unitId !== owner.unitId || unit?.revisionId !== owner.revisionId || !Array.isArray(unit.orderedSpans))
      throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
    if (version === LEXICAL_SERIALIZATION && unit.nativeCellFields !== undefined) {
      // Stored payloads deliberately use the local empty vault namespace.
      // Validate its consistency before substituting a validation-only namespace;
      // never overwrite a foreign nested namespace and hide a mixed owner.
      let parsed: ReturnType<typeof SemanticUnitSchema.safeParse>
      try {
        const local = structuredClone(unit),
          refs = semanticUnitSourceSpans(local),
          namespace = local.orderedSpans[0]?.rootRef?.vaultId
        if (typeof namespace !== 'string' || refs.some((ref) => ref.rootRef.vaultId !== namespace))
          throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
        if (!namespace) for (const ref of refs) ref.rootRef = { ...ref.rootRef, vaultId: 'lexical-local-validation' }
        parsed = SemanticUnitSchema.safeParse(local)
      } catch {
        throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
      }
      if (!parsed.success) throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
      for (const item of parsed.data.nativeCellFields ?? []) {
        const values = nativeCellFieldValues(item)
        for (const field of nativeCellFieldNames) {
          const value = values[field]
          if (value !== null) fields.push(typeof value === 'string' ? value : JSON.stringify(value))
        }
      }
    }
    if (unit.auxiliary !== undefined && (!Array.isArray(unit.auxiliary) || unit.auxiliary.length > 200))
      throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
    for (const value of unit.auxiliary ?? []) {
      const parsed = AuxiliaryMetadataSchema.safeParse(value)
      if (
        !parsed.success ||
        parsed.data.revisionId !== owner.revisionId ||
        (parsed.data.origin === 'human' && (!parsed.data.constraintRef || !unit.manualConstraintRefs?.includes(parsed.data.constraintRef)))
      )
        throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
      fields.push(parsed.data.value)
    }
    for (const span of unit.orderedSpans) {
      const location = SourceLocationSchema.parse(span.location)
      if (span.revisionId !== owner.revisionId || location.revisionId !== owner.revisionId) throw new Error('LEXICAL_FIELD_OWNER_MISMATCH')
      // A path whose own validation is missing/restricted cannot become an
      // exact field assertion merely because the enclosing root is readable.
      if (location.validationStatus !== 'verified' || location.precision === 'unknown') continue
      switch (location.kind) {
        case 'field':
          fields.push(...location.fieldPath.map(String))
          break
        case 'text':
          fields.push(...(location.chapterPath ?? []))
          headings.push(...(location.chapterPath ?? []))
          break
        case 'code':
          if (location.symbol) fields.push(location.symbol)
          break
        case 'sheet':
          fields.push(location.sheetName)
          if (version === LEXICAL_SERIALIZATION) fields.push(location.sheetId, location.region)
          break
      }
    }
  } else if (version !== 'chunk-body-v1') throw new Error('LEXICAL_FIELDS_UNAVAILABLE')
  const fieldText = [...new Set(fields.map(normalizeLexical))].join('\n'),
    headingText = [...new Set(headings.map(normalizeLexical))].join('\n'),
    text = navigation ? '' : version === 'chunk-body-v1' ? body : normalizeLexical(body),
    indexedFields = navigation || version === 'chunk-body-v1' ? '' : fieldText,
    identifiers =
      navigation || version === 'chunk-body-v1'
        ? ''
        : [...new Set(identifierRanges(foldLexicalWidth(body + '\n' + fields.join('\n'))).map((m) => normalizeLexical(m[0])))].join('\n')
  return {
    text,
    identifiers,
    fields: indexedFields,
    searchText: navigation ? '' : normalizeLexical(body) + '\n' + (version === 'chunk-body-v1' ? headingText : fieldText),
    exactFields: navigation ? [] : [normalizeLexical(body), ...(version === 'chunk-body-v1' ? headings : fields).map(normalizeLexical)],
    headings: navigation ? '' : headingText,
    inputHash:
      version === 'chunk-body-v1'
        ? hash(body)
        : hash(JSON.stringify([version, LEXICAL_NORMALIZATION, body, auxiliary, text, identifiers, indexedFields]))
  }
}
