import { SourceIRSchema, SourceSpanRefSchema, sameSource, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { isDeepStrictEqual } from 'node:util'
import { codeAnchorScopes } from './codeAnchorScopes'

export type OverrideArtifactPair = { oldArtifactBytes: Uint8Array; newArtifactBytes: Uint8Array }

export type OverrideAnchorMapping =
  | { state: 'mapped'; candidate: SourceSpanRef; basis: 'same_artifact' | 'stable_native' }
  | { state: 'conflicted' | 'orphaned'; candidate: null; reasonCode: string }

const failure = (state: 'conflicted' | 'orphaned', reasonCode: string): OverrideAnchorMapping => ({ state, candidate: null, reasonCode })
const precision = { unknown: 0, source: 1, unit: 2, exact: 3 }
const identity = (span: SourceSpanRef) => JSON.stringify({ ...span, textRange: undefined })
/** Linear overlapping matching; the second hit already proves ambiguity. */
function contextMatcher(pattern: string): (text: string) => number[] {
  if (!pattern) return () => []
  const prefix = new Uint32Array(pattern.length)
  for (let index = 1, matched = 0; index < pattern.length; index++) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = prefix[matched - 1]
    if (pattern[index] === pattern[matched]) matched++
    prefix[index] = matched
  }
  return (text) => {
    const result: number[] = []
    for (let index = 0, matched = 0; index < text.length; index++) {
      while (matched > 0 && text[index] !== pattern[matched]) matched = prefix[matched - 1]
      if (text[index] === pattern[matched]) matched++
      if (matched === pattern.length) {
        result.push(index - pattern.length + 1)
        if (result.length === 2) return result
        matched = prefix[matched - 1]
      }
    }
    return result
  }
}
function artifactLocation(span: SourceSpanRef): string {
  const { revisionId: _revision, precision: _precision, validationStatus: _validation, ...location } = span.location
  // SourceIR text-unit UUIDs are regenerated, not source-native identities.
  if (location.kind === 'text') delete location.unitId
  return JSON.stringify([span.view, location])
}
function nativeIdentities(ir: SourceIR, sameSnapshot: boolean, codeIdentity: (span: SourceSpanRef) => string | null) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    keyFields = new Map<string, SourceIR['nodes']>(),
    documents = new Set<number>()
  for (const node of ir.nodes)
    for (const ref of node.nativeRefs) {
      if (ref.location.kind !== 'field') continue
      const path = ref.location.fieldPath
      if (path[0] === '$' && typeof path[1] === 'number') documents.add(path[1])
      if (path.at(-1) === '$key') {
        const key = JSON.stringify(path.slice(0, -1)),
          values = keyFields.get(key) ?? []
        if (!values.some((value) => value.id === node.id)) values.push(node)
        keyFields.set(key, values)
      }
    }
  const namedField = (path: (string | number)[]) => {
    if (path[0] !== '$' || path[1] !== 0 || documents.size !== 1 || path.length < 3) return null
    const keys: SourceIR['nodes'][] = []
    for (let index = 2; index < path.length; index++) {
      if (typeof path[index] !== 'string' || path[index] === '$key') return null
      const fields = keyFields.get(JSON.stringify(path.slice(0, index + 1))) ?? []
      if (
        !fields.length ||
        fields.some(
          (node) => node.field?.value !== path[index] || node.nativeRefs.some((ref) => ref.location.validationStatus !== 'verified')
        )
      )
        return null
      keys.push(fields)
    }
    return keys
  }
  return {
    key(span: SourceSpanRef): string | null {
      const location = span.location,
        node = nodes.get(span.unitId)
      if (!node) return null
      if (
        ir.formatFamily === 'native' &&
        ir.rootRef.entityType === 'note' &&
        (location.kind === 'native' || location.kind === 'block') &&
        location.blockId
      )
        return JSON.stringify(['block', location.blockId, span.view])
      if (ir.formatFamily === 'table' && location.kind === 'sheet' && node.cell)
        return JSON.stringify([
          'cell',
          location.sheetId,
          location.rowStart,
          location.rowEnd,
          location.columnStart,
          location.columnEnd,
          span.view
        ])
      if (ir.formatFamily === 'structured' && location.kind === 'field' && namedField(location.fieldPath))
        return JSON.stringify(['field', location.fieldPath, span.view])
      if (ir.formatFamily === 'code' && location.kind === 'code' && location.symbol) {
        if (sameSnapshot && location.fileIdentity === ir.snapshotHash)
          return JSON.stringify(['code_bytes', location.byteStart, location.byteEnd, span.view])
        return codeIdentity(span)
      }
      // Shape IDs are slide-local, and transcript segment IDs may be regenerated.
      // Only an unchanged original snapshot supplies a stable coordinate frame.
      if (sameSnapshot && ir.formatFamily === 'presentation' && location.kind === 'slide' && location.shapeId)
        return JSON.stringify(['shape', location.slide, location.shapeId, span.view, node.text === null ? 'object' : 'text'])
      if (sameSnapshot && ir.formatFamily === 'media' && location.kind === 'media' && location.endMs > location.startMs)
        return JSON.stringify(['media', location.startMs, location.endMs, location.speakerRef ?? null, span.view])
      // Generated Yjs/artifact record IDs and ordinal array/slide/cue positions
      // are never promoted into cross-snapshot business identities.
      return null
    },
    ambiguous(span: SourceSpanRef) {
      return span.location.kind === 'field' && (namedField(span.location.fieldPath)?.some((keys) => keys.length !== 1) ?? false)
    }
  }
}

/** Data-only anchor correspondence. It grants no read/write/queue authority,
 * does not persist decisions and does not prove whole-patch compatibility.
 * The rebase owner must authorize old/new immutable revisions, check epochs and
 * validate the complete mapped patch set before offering inheritance. */
export function createOverrideAnchorMapper(
  oldInput: SourceIR,
  newInput: SourceIR,
  artifacts?: OverrideArtifactPair
): (anchor: SourceSpanRef) => OverrideAnchorMapping {
  if (!sameSource(oldInput.rootRef, newInput.rootRef)) return () => failure('conflicted', 'SOURCE_MISMATCH')
  let oldIR: SourceIR, newIR: SourceIR, oldMap: ReturnType<typeof createSourceTextMap>, newMap: ReturnType<typeof createSourceTextMap>
  try {
    oldIR = SourceIRSchema.parse(oldInput)
    newIR = SourceIRSchema.parse(newInput)
    oldMap = createSourceTextMap(oldIR)
    newMap = createSourceTextMap(newIR)
  } catch {
    return () => failure('conflicted', 'REPRESENTATION_MAP_UNAVAILABLE')
  }
  const oldNodes = new Map(oldIR.nodes.map((node) => [node.id, node])),
    newNodes = new Map(newIR.nodes.map((node) => [node.id, node])),
    sameSnapshot = oldIR.snapshotHash === newIR.snapshotHash && oldIR.formatFamily === newIR.formatFamily,
    oldIdentities = nativeIdentities(oldIR, sameSnapshot, sameSnapshot ? () => null : codeAnchorScopes(oldIR, artifacts?.oldArtifactBytes)),
    newIdentities = nativeIdentities(newIR, sameSnapshot, sameSnapshot ? () => null : codeAnchorScopes(newIR, artifacts?.newArtifactBytes)),
    sameArtifact =
      oldIR.snapshotHash === newIR.snapshotHash && oldIR.artifactHash === newIR.artifactHash && oldIR.formatFamily === newIR.formatFamily,
    byArtifact = new Map<string, SourceSpanRef[]>(),
    byNative = new Map<string, SourceSpanRef[]>(),
    oldByNative = new Map<string, SourceSpanRef[]>(),
    ambiguousNative = newIR.issues.some((issue) => issue.code.includes('AMBIGUOUS')),
    oldStarts = new Map(oldIR.sourceMaps.map((map) => [map.nativeSpan.unitId, map.canonicalStart])),
    fullNewText = new Map<string, string>(),
    fullOldText = new Map<string, string>()
  for (const node of oldIR.nodes)
    for (const ref of node.nativeRefs) {
      const key = oldIdentities.key(ref)
      if (key) {
        const refs = oldByNative.get(key) ?? []
        refs.push(ref)
        oldByNative.set(key, refs)
      }
    }
  for (const node of newIR.nodes)
    for (const ref of node.nativeRefs) {
      const artifactKey = artifactLocation(ref),
        nativeKey = newIdentities.key(ref)
      const refs = byArtifact.get(artifactKey) ?? []
      refs.push(ref)
      byArtifact.set(artifactKey, refs)
      if (nativeKey) {
        const refs = byNative.get(nativeKey) ?? []
        refs.push(ref)
        byNative.set(nativeKey, refs)
      }
    }
  const newText = (ref: SourceSpanRef): string => {
    const cached = fullNewText.get(ref.unitId)
    if (cached !== undefined) return cached
    const text = newMap.slice(ref.unitId, 0, newMap.length(ref.unitId)).text
    fullNewText.set(ref.unitId, text)
    return text
  }
  const oldText = (ref: SourceSpanRef) => {
    const cached = fullOldText.get(ref.unitId)
    if (cached !== undefined) return cached
    const text = oldMap.slice(ref.unitId, 0, oldMap.length(ref.unitId)).text
    fullOldText.set(ref.unitId, text)
    return text
  }
  return (raw) => {
    let anchor: SourceSpanRef
    try {
      anchor = SourceSpanRefSchema.parse(raw)
    } catch {
      return failure('conflicted', 'ORIGINAL_ANCHOR_INVALID')
    }
    const original = oldNodes.get(anchor.unitId)
    if (
      !original ||
      !sameSource(anchor.rootRef, oldIR.rootRef) ||
      anchor.sourceSnapshotHash !== oldIR.snapshotHash ||
      anchor.location.validationStatus !== 'verified' ||
      precision[anchor.location.precision] < precision.unit ||
      !original.nativeRefs.some((ref) => identity(ref) === identity(anchor))
    )
      return failure('conflicted', 'ORIGINAL_ANCHOR_INVALID')
    let selected = '',
      oldFull = '',
      oldStart = 0,
      oldEnd = 0
    if (original.text !== null && original.text !== '') {
      try {
        const read = oldMap.resolve(anchor)
        selected = read.text
        oldFull = oldText(anchor)
        oldStart = read.span.textRange.start - oldStarts.get(anchor.unitId)!
        oldEnd = read.span.textRange.end - oldStarts.get(anchor.unitId)!
      } catch {
        return failure('conflicted', 'ORIGINAL_ANCHOR_INVALID')
      }
    } else if (anchor.textRange) return failure('conflicted', 'ORIGINAL_ANCHOR_INVALID')
    const nativeKey = oldIdentities.key(anchor),
      basis = sameArtifact ? ('same_artifact' as const) : ('stable_native' as const)
    if (!sameArtifact && !nativeKey) return failure('orphaned', 'STABLE_NATIVE_IDENTITY_UNAVAILABLE')
    const candidates = sameArtifact ? (byArtifact.get(artifactLocation(anchor)) ?? []) : (byNative.get(nativeKey!) ?? [])
    if (
      !sameArtifact &&
      nativeKey &&
      (oldIdentities.ambiguous(anchor) ||
        candidates.some((ref) => newIdentities.ambiguous(ref)) ||
        (oldIR.formatFamily !== 'native' &&
          (new Set((oldByNative.get(nativeKey) ?? []).map((ref) => ref.unitId)).size !== 1 ||
            new Set(candidates.map((ref) => ref.unitId)).size > 1)))
    )
      return failure('conflicted', 'ANCHOR_AMBIGUOUS')
    if (!candidates.length)
      return ambiguousNative ? failure('conflicted', 'ANCHOR_AMBIGUOUS') : failure('orphaned', 'STABLE_NATIVE_IDENTITY_MISSING')
    if (original.text === null && !sameArtifact) return failure('conflicted', 'NON_TEXT_CONTENT_PROOF_UNAVAILABLE')
    const results = new Map<string, SourceSpanRef>(),
      context = [...oldFull],
      prefix = context.slice(Math.max(0, oldStart - 32), oldStart).join(''),
      suffix = context.slice(oldEnd, oldEnd + 32).join(''),
      findContext = contextMatcher(prefix + selected + suffix),
      oldRefs =
        !sameArtifact && nativeKey
          ? [...new Map((oldByNative.get(nativeKey) ?? []).map((ref) => [ref.unitId, ref])).values()].filter((ref) => {
              const text = oldNodes.get(ref.unitId)!.text
              return text !== null && text !== ''
            })
          : []
    if (oldFull && oldRefs.filter((ref) => oldText(ref) === oldFull).length > 1) return failure('conflicted', 'ANCHOR_AMBIGUOUS')
    let oldContextHits: number | undefined
    const oldContextUnique = () => {
      if (oldContextHits === undefined) {
        oldContextHits = 0
        for (const ref of oldRefs) {
          oldContextHits += findContext(oldText(ref)).length
          if (oldContextHits > 1) break
        }
      }
      return oldContextHits === 1
    }
    let lower = false,
      unverified = false
    for (const ref of candidates) {
      if (ref.location.validationStatus !== 'verified') {
        unverified = true
        continue
      }
      if (precision[ref.location.precision] < precision[anchor.location.precision] || precision[ref.location.precision] < precision.unit) {
        lower = true
        continue
      }
      const node = newNodes.get(ref.unitId)!
      if (!sameArtifact && (!isDeepStrictEqual(original.cell, node.cell) || !isDeepStrictEqual(original.field, node.field))) continue
      if (original.text === null || original.text === '') {
        if (node.text === original.text && node.kind === original.kind) results.set(identity(ref), structuredClone(ref))
      } else if (node.text !== null && node.text !== '') {
        const text = newText(ref),
          ranges: { start: number; end: number }[] = []
        if (text === oldFull) ranges.push({ start: oldStart, end: oldEnd })
        else {
          const matches = findContext(text)
          if (matches.length && !sameArtifact && !oldContextUnique()) return failure('conflicted', 'ANCHOR_AMBIGUOUS')
          for (const offset of matches) {
            const at = offset + prefix.length,
              start = [...text.slice(0, at)].length
            ranges.push({ start, end: start + [...selected].length })
          }
        }
        for (const range of ranges) {
          const slice = newMap.slice(ref.unitId, range.start, range.end),
            candidate = { ...ref, textRange: slice.span.textRange }
          results.set(JSON.stringify(candidate), candidate)
        }
      }
      if (results.size > 1) return failure('conflicted', 'ANCHOR_AMBIGUOUS')
    }
    if (lower) return failure('conflicted', 'LOCATION_PRECISION_LOWER')
    if (unverified) return failure('conflicted', 'TARGET_LOCATION_UNVERIFIED')
    if (results.size === 1) return { state: 'mapped', candidate: [...results.values()][0], basis }
    return failure('conflicted', 'ANCHOR_CONTENT_CHANGED')
  }
}
export function mapOverrideAnchor(
  oldIR: SourceIR,
  newIR: SourceIR,
  anchor: SourceSpanRef,
  artifacts?: OverrideArtifactPair
): OverrideAnchorMapping {
  return createOverrideAnchorMapper(oldIR, newIR, artifacts)(anchor)
}
