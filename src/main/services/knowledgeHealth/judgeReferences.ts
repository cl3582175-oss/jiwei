import type { GoldAtom, OriginalAnchor, SourceRef } from '@shared/ragCore'
import { v7 as uuidv7 } from 'uuid'
import { CODE_EXTS } from '@shared/attachments'
import { decodeSourceText } from '@shared/sourceText'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { payloadHash } from '../../db/derivedPayloads'
import { readOpenedNoteState } from '../noteStoredState'
import { createNativeNoteArtifact } from '../parsers/nativeUnits'
import { readNativeArtifact, type NativeDocumentArtifact, type NativeNode, type NativeParseResult } from '../parsers/nativeDocument'
import { captureOriginal, captureOriginalAssetBytes, readOriginalAssetPath } from './sourceInput'
import { createKnowledgeAccess } from './access'
import type { Q0JudgeCitation, Q0JudgeQuestion, Q0JudgeReference } from './judgeProtocol'
import { assertRegisteredKnowledgeConnection } from './vault'
import { readIndependentMediaReferenceForOriginal } from './independentMediaReferences'
import type { IndependentMediaReference } from '@shared/knowledgeIndependentMediaReference'
import { readJudgeTableContext } from './judgeTableContext'
import { encodeDocxJudgeReference, type DocxJudgeReferenceLayout } from './judgeDocxReference'

const key = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
const textExtensions = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'ndjson',
  'xml',
  'yaml',
  'yml',
  'srt',
  'vtt',
  ...CODE_EXTS
])
const tasks: Readonly<Record<string, string>> = {
  pdf: 'parsePdf',
  docx: 'parseDocx',
  doc: 'parseDoc',
  xlsx: 'parseXlsx',
  pptx: 'parsePptx',
  csv: 'parseCsv',
  html: 'parseHtml',
  htm: 'parseHtml',
  epub: 'parseEpub',
  json: 'parseCode',
  xml: 'parseCode',
  yaml: 'parseCode',
  yml: 'parseCode'
}
type Reading = {
  root: SourceRef
  originalHash: string
  text: string
  originalBytes?: Uint8Array
  decoded?: string
  nodes?: NativeNode[]
  referenceHash: string
  coverage: Q0JudgeReference['coverage']
  independentMedia?: IndependentMediaReference
}
function unavailable(): never {
  throw new Error('EVALUATION_JUDGE_REFERENCE_ANCHOR_UNAVAILABLE')
}
function sheetRegion(region: string) {
  const cell = (value: string) => {
    const match = /^([A-Z]+)([1-9]\d*)$/.exec(value)
    if (!match) return null
    const column = [...match[1]].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0)
    const row = Number(match[2])
    return Number.isSafeInteger(row) && Number.isSafeInteger(column) ? { row, column } : null
  }
  const [start, end = start] = region.split(':'),
    a = cell(start),
    b = cell(end)
  return a && b && a.row <= b.row && a.column <= b.column ? { a, b } : null
}
function matchedText(reading: Reading, anchor: OriginalAnchor): string {
  if (key(anchor.rootRef) !== key(reading.root) || anchor.originalHash !== reading.originalHash) return unavailable()
  const location = anchor.location
  if (location.kind === 'media' && reading.independentMedia) {
    const reference = reading.independentMedia
    if (
      location.region ||
      location.startMs < reference.range.startMs ||
      location.endMs > reference.range.endMs ||
      location.endMs <= location.startMs
    )
      return unavailable()
    // A full human transcript gives independent context for a contained anchor;
    // it never invents word alignment or claims a temporally sliced quotation.
    return JSON.stringify({
      coverage: 'full_source_context_for_contained_anchor',
      requestedRange: { startMs: location.startMs, endMs: location.endMs },
      referenceRange: reference.range,
      temporalWordAlignment: 'unavailable',
      transcript: reference.transcript
    })
  }
  if (location.kind === 'text' && reading.decoded !== undefined) {
    const codepoints = [...reading.decoded]
    if (location.start < 0 || location.end > codepoints.length || location.end <= location.start) return unavailable()
    return codepoints.slice(location.start, location.end).join('')
  }
  if (location.kind === 'code' && reading.originalBytes) {
    if (location.byteEnd > reading.originalBytes.length || location.byteEnd <= location.byteStart) return unavailable()
    try {
      return decodeSourceText(reading.originalBytes.subarray(location.byteStart, location.byteEnd)).text
    } catch {
      return unavailable()
    }
  }
  const matched = (reading.nodes ?? []).filter((node) => {
    if (!node.text || node.unavailable) return false
    return [node.location, ...(node.locations ?? [])].some((native) => {
      if (native.kind !== location.kind || native.validationStatus !== 'verified') return false
      switch (location.kind) {
        case 'native':
          return (
            native.kind === 'native' && native.recordId === location.recordId && (!location.blockId || native.blockId === location.blockId)
          )
        case 'sheet': {
          if (native.kind !== 'sheet' || native.sheetId !== location.sheetId) return false
          const outer = sheetRegion(location.region),
            inner = sheetRegion(native.region)
          return (
            !!outer &&
            !!inner &&
            inner.a.row >= outer.a.row &&
            inner.b.row <= outer.b.row &&
            inner.a.column >= outer.a.column &&
            inner.b.column <= outer.b.column
          )
        }
        case 'page':
          return (
            native.kind === 'page' && native.page >= location.page && (native.pageEnd ?? native.page) <= (location.pageEnd ?? location.page)
          )
        case 'slide':
          return native.kind === 'slide' && native.slide === location.slide && (!location.shapeId || native.shapeId === location.shapeId)
        case 'field':
          return (
            native.kind === 'field' &&
            JSON.stringify(native.fieldPath) === JSON.stringify(location.fieldPath) &&
            native.start <= location.start &&
            native.end >= location.end
          )
        case 'message':
          return (
            native.kind === 'message' &&
            native.messageId === location.messageId &&
            (!location.threadId || native.threadId === location.threadId)
          )
        case 'media':
          return native.kind === 'media' && native.startMs >= location.startMs && native.endMs <= location.endMs
        default:
          return false
      }
    })
  })
  if (!matched.length) return unavailable()
  return matched.map((node) => node.text!).join('\n')
}
function artifactReading(
  root: SourceRef,
  originalHash: string,
  artifact: NativeDocumentArtifact,
  docxReferenceLayout?: DocxJudgeReferenceLayout
): Reading {
  if (artifact.sourceHash !== originalHash || payloadHash(artifact.bytes) !== artifact.hash)
    throw new Error('EVALUATION_JUDGE_ORIGINAL_CHANGED')
  const native = readNativeArtifact(artifact)
  if (native.sourceHash !== originalHash) throw new Error('EVALUATION_JUDGE_ORIGINAL_CHANGED')
  const tableContext = ['xlsx', 'csv'].includes(native.format)
    ? readJudgeTableContext(artifact, {
        rootRef: root,
        snapshotHash: originalHash,
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      })
    : undefined
  // Entire independent native extraction, with explicit warnings; never a
  // candidate, corrected unit, projected prefix, source_segments or gold text.
  if (native.format === 'docx' && docxReferenceLayout)
    return {
      root,
      originalHash,
      text: encodeDocxJudgeReference(native, docxReferenceLayout),
      nodes: native.nodes,
      referenceHash: artifact.hash,
      coverage: 'excerpt'
    }
  const text = JSON.stringify({
    sourceHash: originalHash,
    engine: native.engine,
    coverage: 'native_text_extraction_only',
    nodes: native.nodes.map(({ key, text, location, locations, issues, unavailable, cell, field }) => ({
      key,
      text,
      location,
      locations,
      issues,
      unavailable,
      cell,
      field
    })),
    ...(tableContext ? { tableContext } : {})
  })
  return { root, originalHash, text, nodes: native.nodes, referenceHash: artifact.hash, coverage: 'excerpt' }
}

/** Independent original reader. Missing OCR/ASR or unverifiable native anchors
 * remain unscored; the current candidate cannot supply its own references. */
export async function readIndependentJudgeReferences(
  opened: OpenedRepresentationVault,
  atoms: readonly GoldAtom[],
  citations: readonly Q0JudgeCitation[],
  signal: AbortSignal,
  docxReferenceLayout?: DocxJudgeReferenceLayout
) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (atoms.length > 10000 || citations.length > 10000) throw new Error('EVALUATION_JUDGE_REFERENCE_LIMIT')
  const access = createKnowledgeAccess(opened.connection, opened.vaultId),
    epoch = access.policyStamp().epoch
  const roots = new Map<string, SourceRef>(),
    bindings: Record<string, string> = Object.create(null),
    aliases = new Map<string, SourceRef>()
  const add = (alias: string, root: SourceRef) => {
    if (root.vaultId !== opened.vaultId || !['source', 'note'].includes(root.entityType))
      throw new Error('EVALUATION_JUDGE_REFERENCE_RESTRICTED')
    const old = aliases.get(alias)
    if (old && key(old) !== key(root)) throw new Error('EVALUATION_JUDGE_REFERENCE_ALIAS_CHANGED')
    aliases.set(alias, root)
    roots.set(key(root), root)
    bindings[alias] = root.entityId
    if (aliases.size > 200 || roots.size > 200) throw new Error('EVALUATION_JUDGE_REFERENCE_LIMIT')
  }
  for (const atom of atoms) add(atom.datasetSourceKey, atom.rootRef)
  for (const citation of citations) {
    if (!['source', 'note'].includes(citation.parentType)) throw new Error('EVALUATION_JUDGE_REFERENCE_RESTRICTED')
    const root = { vaultId: opened.vaultId, entityType: citation.parentType as 'source' | 'note', entityId: citation.parentId }
    if (!roots.has(key(root))) add('citation:' + key(root), root)
  }
  const authorize = () => {
    signal.throwIfAborted()
    assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
    if (access.policyStamp().epoch !== epoch) throw new Error('EVALUATION_JUDGE_REFERENCE_PERMISSION_CHANGED')
    for (const rootRef of roots.values()) {
      const grant = access.authorize({ rootRef, purpose: 'evaluation_judge', sink: { type: 'local' } })
      if (grant.decision !== 'allowed' || grant.sourceClass !== 'knowledge' || grant.retention.class !== 'source')
        throw new Error('EVALUATION_JUDGE_REFERENCE_RESTRICTED')
    }
  }
  authorize()
  const receipts: { assertCurrent(): void }[] = [],
    readings = new Map<string, Reading>()
  let bytes = 0
  for (const root of roots.values()) {
    authorize()
    const original = await captureOriginal(opened, root, signal)
    receipts.push(original)
    let reading: Reading
    if (root.entityType === 'note') {
      const state = readOpenedNoteState(opened.connection, root.entityId)
      if (payloadHash(state) !== original.proof.snapshotHash) throw new Error('EVALUATION_JUDGE_ORIGINAL_CHANGED')
      reading = artifactReading(root, original.proof.snapshotHash, createNativeNoteArtifact(root.entityId, state))
    } else {
      const asset = readOriginalAssetPath(opened, original.proof),
        ext = asset.ext.toLowerCase().replace(/^\./, '')
      const needsNative = atoms.some(
        (atom) =>
          key(atom.rootRef) === key(root) &&
          [...atom.nativeSpans, ...atom.requiredContext.flatMap((context) => context.spans)].some(
            (span) => !['text', 'code'].includes(span.location.kind)
          )
      )
      if (ext === 'wav') {
        const retained = await readIndependentMediaReferenceForOriginal(opened, root, original.proof.snapshotHash, signal)
        receipts.push(retained)
        reading = {
          root,
          originalHash: original.proof.snapshotHash,
          text: JSON.stringify(retained.reference),
          referenceHash: retained.reference.referenceHash,
          coverage: 'excerpt',
          independentMedia: retained.reference
        }
      } else if (textExtensions.has(ext) && !needsNative) {
        const captured = await captureOriginalAssetBytes(opened, original.proof, signal, 8 * 1024 * 1024)
        const decoded = decodeSourceText(captured.bytes, { allowUtf16: true }).text
        reading = {
          root,
          originalHash: original.proof.snapshotHash,
          text: decoded,
          decoded,
          originalBytes: captured.bytes,
          referenceHash: original.proof.snapshotHash,
          coverage: 'full_body'
        }
      } else {
        const task = tasks[ext]
        if (!task) throw new Error('EVALUATION_JUDGE_REFERENCE_ENGINE_UNAVAILABLE')
        const { runInWorker } = await import('../jobs')
        const parsed = await runInWorker<NativeParseResult>(task, { path: asset.path, ext, nativeArtifact: true }, undefined, signal)
        original.assertCurrent()
        authorize()
        reading = artifactReading(root, original.proof.snapshotHash, parsed.nativeArtifact, docxReferenceLayout)
      }
    }
    bytes += Buffer.byteLength(reading.text)
    if (bytes > 64 * 1024 * 1024) throw new Error('EVALUATION_JUDGE_REFERENCE_LIMIT')
    for (const atom of atoms)
      if (key(atom.rootRef) === key(root) && atom.originalHash !== reading.originalHash)
        throw new Error('EVALUATION_JUDGE_ORIGINAL_CHANGED')
    readings.set(key(root), reading)
  }
  let renderedBytes = 0
  const references: Q0JudgeReference[] = [...aliases].map(([alias, root], index) => {
    const reading = readings.get(key(root))!
    renderedBytes += Buffer.byteLength(reading.text)
    if (renderedBytes > 64 * 1024 * 1024) throw new Error('EVALUATION_JUDGE_REFERENCE_LIMIT')
    return {
      id: 'ref-' + (index + 1),
      sourceId: alias,
      text: reading.text,
      referenceSha256: reading.referenceHash,
      coverage: reading.coverage,
      original: { rootRef: root, originalHash: reading.originalHash },
      ...(reading.decoded === undefined ? {} : { start: 0, end: [...reading.decoded].length })
    }
  })
  const gold: Q0JudgeQuestion['goldAtoms'] = atoms.map((atom) => {
    const reading = readings.get(key(atom.rootRef))!
    const quote = atom.nativeSpans.map((span) => matchedText(reading, span)).join('\n')
    renderedBytes += Buffer.byteLength(quote)
    if (renderedBytes > 64 * 1024 * 1024) throw new Error('EVALUATION_JUDGE_REFERENCE_LIMIT')
    return {
      id: atom.id,
      sourceIds: [atom.datasetSourceKey],
      quote,
      requiredFragments: [
        atom.fact,
        ...atom.fieldAssertions.map((field) => JSON.stringify(field)),
        ...atom.requiredContext.map((context) =>
          JSON.stringify({
            condition: context.condition,
            headers: context.headers,
            units: context.units,
            original: context.spans.map((span) => matchedText(reading, span))
          })
        )
      ]
    }
  })
  const assertCurrent = () => {
    authorize()
    for (const receipt of receipts) receipt.assertCurrent()
    for (const root of roots.values())
      if (
        root.entityType === 'note' &&
        payloadHash(readOpenedNoteState(opened.connection, root.entityId)) !== readings.get(key(root))!.originalHash
      )
        throw new Error('EVALUATION_JUDGE_ORIGINAL_CHANGED')
  }
  assertCurrent()
  return Object.freeze({ references, gold, bindings, roots: [...roots.values()], assertCurrent })
}
