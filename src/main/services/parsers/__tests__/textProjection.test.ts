import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
import { v7 as uuidv7 } from 'uuid'
import { documentTextArtifact } from '../documentText'
import { nativeText } from '../nativeText'
import { buildDocumentResults } from '../documentPipeline'
import { createNativeArtifact, readNativeArtifact, nativeHash } from '../nativeDocument'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { payloadHash } from '../../../db/derivedPayloads'
import { validateDraftPatches } from '../../knowledgeHealth/draftValidation'
import { PatchSchema } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { documentSourceIR } from '../sourceIR'
import { coverageMeasurement } from '../../knowledgeHealth/coverage'

function parseOriginalText(text: string, parts?: Record<string, string>) {
  const bytes = Buffer.from('\ufeff' + text),
    artifact = documentTextArtifact(bytes, 'txt', parts)
  return documentSourceIR(artifact, {
    rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'text-coverage' },
    snapshotHash: nativeHash(bytes),
    revisionId: uuidv7(),
    parserProfileId: uuidv7()
  })
}

it('measures decoded original characters independently of parser nodes and explicitly accounts for omitted whitespace', () => {
  const text = 'FIRST😀 original.\r\n\r\nLAST 中文 fact.',
    ir = parseOriginalText(text),
    inventory = ir.contentInventory,
    all = [
      ...inventory.represented.spans,
      ...inventory.explicitlyExcluded.spans,
      ...inventory.unavailable.spans,
      ...inventory.unknown.spans
    ]
  expect(inventory.unit).toBe('char')
  expect(inventory.expected.state).toBe('known')
  expect(coverageMeasurement(inventory, all)).toMatchObject({
    value: { state: 'known', value: [...text].length, unit: 'char' },
    denominator: { state: 'known', value: [...text].length, unit: 'char' }
  })
  expect(coverageMeasurement(inventory, inventory.represented.spans).value).toMatchObject({
    state: 'known',
    value: [...text].length - 4
  })
  expect(inventory.explicitlyExcluded.reasonCode).toBe('DOCUMENT_WHITESPACE_NOT_INDEXED')
  expect(inventory.unknown.spans).toEqual([])
  for (const span of inventory.explicitlyExcluded.spans) {
    if (span.location.kind !== 'text') throw new Error('Original character coordinates required')
    expect([...text].slice(span.location.start, span.location.end).join('')).toMatch(/^\s+$/u)
  }
  expect(ir.capabilities.parse.status).toBe('partial')
})

it('keeps unlocated repeated text in prior artifacts explicitly unknown instead of inventing original positions', () => {
  const text = 'Known first.\n\nDUPLICATE\n\nDUPLICATE',
    bytes = Buffer.from('\ufeff' + text),
    native = readNativeArtifact(documentTextArtifact(bytes, 'txt')),
    // Prior artifacts retained these records without an original occurrence
    // proof. A newer consumer cannot recover that authority from equal text.
    nodes = native.nodes.map((node, index) =>
      node.text === 'DUPLICATE'
        ? {
            ...node,
            location: {
              kind: 'field' as const,
              fieldPath: ['body', index],
              start: 0,
              end: 9,
              precision: 'unknown' as const,
              validationStatus: 'unverified' as const
            },
            locations: undefined
          }
        : node
    ),
    ir = documentSourceIR(createNativeArtifact('txt', bytes, native.engine, nodes, native.raw), {
      rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'text-coverage' },
      snapshotHash: nativeHash(bytes),
      revisionId: uuidv7(),
      parserProfileId: uuidv7()
    }),
    inventory = ir.contentInventory
  expect(inventory.expected.state).toBe('known')
  expect(coverageMeasurement(inventory, inventory.represented.spans)).toMatchObject({
    value: { state: 'known', value: 'Known first.'.length },
    denominator: { state: 'known', value: [...text].length }
  })
  expect(inventory.unknown.spans.length).toBeGreaterThan(0)
  const unknown = inventory.unknown.spans
    .map((span) => {
      if (span.location.kind !== 'text') throw new Error('Original character coordinates required')
      return [...text].slice(span.location.start, span.location.end).join('')
    })
    .join('')
  expect(unknown.match(/DUPLICATE/g)).toHaveLength(2)
  expect(
    coverageMeasurement(inventory, [...inventory.represented.spans, ...inventory.explicitlyExcluded.spans, ...inventory.unknown.spans])
  ).toMatchObject({ value: { value: [...text].length }, denominator: { value: [...text].length } })
})

it('retains original prose occurrence ranges when repeated text also appears inside a longer paragraph', () => {
  const text = 'START😀\r\n\r\nSHARED😀\r\n\r\nSHARED😀\r\ncondition\r\n\r\nSHARED😀\r\n\r\nEND',
    bytes = Buffer.from('\ufeff' + text),
    ir = parseOriginalText(text),
    repeated = ir.nodes.filter((node) => node.text === 'SHARED😀'),
    extended = ir.nodes.find((node) => node.text === 'SHARED😀\ncondition')!,
    originalLocation = (node: (typeof ir.nodes)[number]) => node.nativeRefs.find((ref) => ref.location.kind === 'text')?.location
  expect(repeated.map(originalLocation)).toMatchObject([
    { kind: 'text', start: 10, end: 17, precision: 'exact', validationStatus: 'verified' },
    { kind: 'text', start: 43, end: 50, precision: 'exact', validationStatus: 'verified' }
  ])
  expect(originalLocation(extended)).toMatchObject({ kind: 'text', start: 21, end: 39, validationStatus: 'verified' })
  expect(ir.nodes.filter((node) => node.text).map((node) => node.text)).toEqual([
    'START😀',
    'SHARED😀',
    'SHARED😀\ncondition',
    'SHARED😀',
    'END'
  ])
  expect(ir.contentInventory.unknown.spans).toEqual([])
  expect(coverageMeasurement(ir.contentInventory, ir.contentInventory.represented.spans)).toMatchObject({
    value: { state: 'known', value: 41 },
    denominator: { state: 'known', value: 57 }
  })
  expect(ir.capabilities.parse.status).toBe('partial')
  const decoded = nativeText(bytes)
  for (const [start, end, byteStart, byteEnd] of [
    [11, 19, 16, 26],
    [46, 54, 55, 65]
  ]) {
    const range = decoded.range(start, end)
    expect(range).toMatchObject({ byteStart, byteEnd, bytePrecision: 'exact' })
    expect(bytes.subarray(range.byteStart!, range.byteEnd!).toString()).toBe('SHARED😀')
  }
})

it('does not turn repeated transformed heading text into a proven literal prose range', () => {
  const bytes = Buffer.from('# SHARED\r\n\r\n# SHARED'),
    artifact = documentTextArtifact(bytes, 'md'),
    ir = documentSourceIR(artifact, {
      rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'markdown' },
      snapshotHash: nativeHash(bytes),
      revisionId: uuidv7(),
      parserProfileId: uuidv7()
    }),
    headings = ir.nodes.filter((node) => node.text === 'SHARED')
  expect(headings).toHaveLength(2)
  expect(headings.every((node) => !node.nativeRefs.some((ref) => ref.location.kind === 'text'))).toBe(true)
  expect(ir.contentInventory.represented.spans).toEqual([])
  expect(ir.contentInventory.unknown.spans.length).toBeGreaterThan(0)
})

it('uses the entire original denominator when the extracted stream was replaced and never counts the replacement as represented', () => {
  const text = 'ACTUAL original first and last fact😀',
    ir = parseOriginalText(text, { body: 'UNRELATED replacement' }),
    inventory = ir.contentInventory
  expect(coverageMeasurement(inventory, inventory.represented.spans)).toMatchObject({
    value: { state: 'known', value: 0 },
    denominator: { state: 'known', value: [...text].length }
  })
  expect(inventory.unknown.spans).toEqual([
    expect.objectContaining({
      location: expect.objectContaining({ kind: 'text', start: 0, end: [...text].length, validationStatus: 'verified' })
    })
  ])
  expect(inventory.explicitlyExcluded.spans).toEqual([])
})

it('does not count a declared verified location whose text differs from the bound original, or invent a denominator for legacy artifacts', () => {
  const bytes = Buffer.from('Bound original text.'),
    artifact = documentTextArtifact(bytes, 'txt'),
    native = readNativeArtifact(artifact),
    context = {
      rootRef: { vaultId: 'vault', entityType: 'source' as const, entityId: 'text-coverage' },
      snapshotHash: nativeHash(bytes),
      revisionId: uuidv7(),
      parserProfileId: uuidv7()
    },
    nodes = native.nodes.map((node) => (node.text ? { ...node, text: 'Forged text content.' } : node)),
    changed = documentSourceIR(createNativeArtifact('txt', bytes, native.engine, nodes, native.raw), context)
  expect(coverageMeasurement(changed.contentInventory, changed.contentInventory.represented.spans)).toMatchObject({
    value: { state: 'known', value: 0 },
    denominator: { state: 'known', value: 20 }
  })
  expect(changed.contentInventory.unknown.spans.length).toBeGreaterThan(0)
  const { encoding: _encoding, ...legacyRaw } = native.raw as Record<string, unknown>,
    legacy = documentSourceIR(createNativeArtifact('txt', bytes, native.engine, native.nodes, legacyRaw), context)
  expect(legacy.contentInventory.expected.state).toBe('unknown')
})

it('parses actual plain text bytes with honest format, original ranges and the final paragraph', () => {
  const bytes = Buffer.from('编号 XJ-017\n\n第一项：不得删除原件。\n\n尾部事实：金额为 250 元。'),
    artifact = documentTextArtifact(bytes, 'txt'),
    native = readNativeArtifact(artifact),
    revisionId = uuidv7(),
    result = buildDocumentResults(artifact, {
      rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
      snapshotHash: nativeHash(bytes),
      revisionId,
      parserProfileId: uuidv7(),
      recipeId: uuidv7(),
      sourceEpoch: 1,
      policyEpoch: 1,
      embeddingProfileId: null
    })
  expect(native.format).toBe('txt')
  expect(native.sourceHash).toBe(nativeHash(bytes))
  expect(result.sourceIR.data!.nodes.map((node) => node.text).join('\n')).toContain('尾部事实：金额为 250 元。')
  expect(result.semanticUnits.data!.length).toBeGreaterThan(0)
  for (const node of native.nodes.filter((node) => node.text)) {
    expect(node.location.kind).toBe('text')
    if (node.location.kind === 'text') expect([...bytes.toString()].slice(node.location.start, node.location.end).join('')).toBe(node.text)
  }
})

it('reorders real decoded text under a verified native stream without upgrading its unknown field geometry', () => {
  const bytes = Buffer.from('FIRST-017 original fact.\n\nLAST-017 distant condition.'),
    artifact = documentTextArtifact(bytes, 'txt'),
    revisionId = uuidv7(),
    recipeId = uuidv7(),
    result = buildDocumentResults(artifact, {
      rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
      snapshotHash: nativeHash(bytes),
      revisionId,
      parserProfileId: uuidv7(),
      recipeId,
      sourceEpoch: 1,
      policyEpoch: 1,
      embeddingProfileId: null
    }),
    ir = result.sourceIR.data!,
    node = ir.nodes.find((node) => node.text?.startsWith('LAST-017'))!,
    parent = ir.nodes.find((candidate) => candidate.id === node.parentId)!,
    anchor = createSourceTextMap(ir).slice(node.id, 0, [...node.text!].length).span,
    patch: HealthPatch = {
      operationId: uuidv7(),
      baseRevisionId: revisionId,
      anchor,
      beforeHash: payloadHash(node.text!),
      type: 'layout_order',
      unitRef: node.nativeRefs[0],
      targetParentRef: parent.nativeRefs[0],
      position: { type: 'first' }
    }
  expect(PatchSchema.safeParse(patch).success, 'the actual parent offered by the UI is a verified stream identity').toBe(true)
  expect(validateDraftPatches(ir, result.semanticUnits.data!, [patch], () => {}, recipeId)).toHaveLength(1)
  expect(parent.nativeRefs[0].location).toMatchObject({ kind: 'native', precision: 'unit', validationStatus: 'verified' })
  expect(parent.nativeRefs.some((ref) => ref.location.kind === 'field' && ref.location.validationStatus === 'unverified')).toBe(true)
  const root = ir.nodes.find((node) => node.parentId === null)!,
    moved: HealthPatch = { ...patch, type: 'structure_move', targetParentRef: root.nativeRefs[0] }
  expect(validateDraftPatches(ir, result.semanticUnits.data!, [moved], () => {}, recipeId)).toHaveLength(1)
  expect(root.nativeRefs.some((ref) => ref.location.kind === 'source' && ref.location.precision === 'source')).toBe(true)
  const forged = structuredClone(patch)
  forged.targetParentRef.location = {
    ...forged.targetParentRef.location,
    recordId: 'unowned-stream'
  } as typeof forged.targetParentRef.location
  expect(() => validateDraftPatches(ir, result.semanticUnits.data!, [forged], () => {}, recipeId)).toThrow('INVALID_INPUT')
})

it('keeps original BOM CRLF emoji code ranges and native block identities for Markdown without duplicating logical text', () => {
  const code = '```js\r\nconst amount = 13; // 😀\r\n```',
    text = '\ufeff# 标题😀\r\n\r\n' + code + '\r\n\r\n尾部事实 MD_LAST_FACT.',
    bytes = Buffer.from(text),
    artifact = documentTextArtifact(bytes, 'md'),
    revisionId = uuidv7(),
    result = buildDocumentResults(artifact, {
      rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'markdown' },
      snapshotHash: nativeHash(bytes),
      revisionId,
      parserProfileId: uuidv7(),
      recipeId: uuidv7(),
      sourceEpoch: 1,
      policyEpoch: 1,
      embeddingProfileId: null
    }),
    ir = result.sourceIR.data!,
    block = ir.nodes.find((node) => node.kind === 'code')!,
    location = block.nativeRefs.find((ref) => ref.location.kind === 'code')?.location
  expect(location).toMatchObject({ kind: 'code', fileIdentity: nativeHash(bytes), lineStart: 3, lineEnd: 5, validationStatus: 'verified' })
  if (location?.kind !== 'code') throw new Error('Verified Markdown code range missing')
  expect(bytes.subarray(location.byteStart, location.byteEnd).toString()).toBe(code)
  const originalText = block.nativeRefs.find((ref) => ref.location.kind === 'text')?.location
  if (originalText?.kind !== 'text') throw new Error('Original decoded range missing')
  expect([...new TextDecoder('utf-8', { fatal: true }).decode(bytes)].slice(originalText.start, originalText.end).join('')).toBe(code)
  for (const node of ir.nodes.filter((node) => node.text))
    expect(node.nativeRefs.some((ref) => ref.location.kind === 'native' && ref.location.validationStatus === 'verified')).toBe(true)
  const layout = createLogicalContentLayout(ir, result.semanticUnits.data!, revisionId),
    unit = result.semanticUnits.data!.find((unit) => unit.orderedSpans.some((span) => span.unitId === block.id))!,
    body = layout.content(layout.bodies.get(unit.unitId)!)
  expect(body.match(/const amount = 13/g)).toHaveLength(1)
  expect(readNativeArtifact(artifact).raw).toMatchObject({ parts: { body: new TextDecoder().decode(bytes) } })
})

it('keeps multiline list and repeated prose occurrences in original CRLF coordinates', () => {
  const text = '- first\r\n  continued😀\r\n- second\r\n\r\nDUPLICATE\r\n\r\nDUPLICATE',
    bytes = Buffer.from(text),
    artifact = documentTextArtifact(bytes, 'md'),
    ir = documentSourceIR(artifact, {
      rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'markdown' },
      snapshotHash: nativeHash(bytes),
      revisionId: uuidv7(),
      parserProfileId: uuidv7()
    }),
    first = ir.nodes.find((node) => node.text === '- first\n  continued😀')!,
    location = first.nativeRefs.find((ref) => ref.location.kind === 'text')?.location
  expect(location).toMatchObject({ kind: 'text', precision: 'exact', validationStatus: 'verified' })
  if (location?.kind !== 'text') throw new Error('Original list range missing')
  expect([...text].slice(location.start, location.end).join('')).toBe('- first\r\n  continued😀')
  const duplicates = ir.nodes.filter((node) => node.text === 'DUPLICATE')
  expect(duplicates).toHaveLength(2)
  expect(duplicates.map((node) => node.nativeRefs.find((ref) => ref.location.kind === 'text')?.location)).toMatchObject([
    { kind: 'text', start: 35, end: 44, validationStatus: 'verified' },
    { kind: 'text', start: 48, end: 57, validationStatus: 'verified' }
  ])
  expect(
    new Set(
      duplicates.flatMap((node) =>
        node.nativeRefs.filter((ref) => ref.location.kind === 'native').map((ref) => JSON.stringify(ref.location))
      )
    ).size
  ).toBe(2)
})

it('does not attach original text or code positions to a substituted decoded stream', () => {
  const bytes = Buffer.from('actual original bytes'),
    artifact = documentTextArtifact(bytes, 'md', { body: '```js\nunrelated();\n```' }),
    context = {
      rootRef: { vaultId: 'vault', entityType: 'source' as const, entityId: 'markdown' },
      snapshotHash: nativeHash(bytes),
      revisionId: uuidv7(),
      parserProfileId: uuidv7()
    },
    ir = documentSourceIR(artifact, context),
    block = ir.nodes.find((node) => node.kind === 'code')!
  expect(block.nativeRefs.every((ref) => !['text', 'code'].includes(ref.location.kind))).toBe(true)
  const native = readNativeArtifact(artifact),
    forged = createNativeArtifact('md', bytes, native.engine, native.nodes, {
      ...(native.raw as Record<string, unknown>),
      encoding: { sourceBytes: Buffer.from('foreign original') }
    })
  expect(() => documentSourceIR(forged, context)).toThrow('DOCUMENT_TEXT_SOURCE_MISMATCH')
})
