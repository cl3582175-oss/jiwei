import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import JSZip from 'jszip'
import { parseXlsx } from '../../parsers/xlsx'
import { parsePptx } from '../../parsers/pptx'
import { parseCode } from '../../parsers/code'
import { buildCodeUnits } from '../../parsers/codeUnits'
import { adaptNativeDocument, createNativeArtifact, readNativeArtifact } from '../../parsers/nativeDocument'
import { actualCst } from '../../parsers/__tests__/cstFixture'
import { xlsxFixture, pptxFixture } from '../../parsers/__tests__/fixtures'
import { createMediaArtifact, buildMediaUnits } from '../../parsers/mediaUnits'
import { payloadHash } from '../../../db/derivedPayloads'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { mapOverrideAnchor } from '../overrideAnchors'
import type { SourceIR, SourceSpanRef } from '@shared/ragCore'

const directories: string[] = []
const rootRef = { vaultId: 'format-override-engineering', entityType: 'source' as const, entityId: 'source' }
const context = (bytes: Uint8Array) => ({ rootRef, snapshotHash: payloadHash(bytes), parserProfileId: uuidv7(), revisionId: uuidv7() })
async function file(extension: string, bytes: Uint8Array | string) {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-override-format-'))
  directories.push(directory)
  const data = typeof bytes === 'string' ? Buffer.from(bytes) : bytes,
    path = join(directory, 'source.' + extension)
  await writeFile(path, data)
  return { path, data, context: context(data) }
}
async function structured(text: string) {
  const input = await file('json', text)
  return (await parseCode(input.path, 'json', { nativeArtifact: true, codeStructure: true, sourceIRContext: input.context })).sourceIR!
}
async function syntaxSource(text: string) {
  const input = await file('ts', text),
    original = await parseCode(input.path, 'ts', { nativeArtifact: true }),
    payload = readNativeArtifact(original.nativeArtifact),
    syntax = actualCst(input.data, 'typescript', input.path),
    artifact = createNativeArtifact('code', input.data, payload.engine, payload.nodes, {
      ...(payload.raw as Record<string, unknown>),
      syntax
    })
  return { ...buildCodeUnits(artifact, input.context), artifactBytes: artifact.bytes }
}
function full(ir: SourceIR, predicate: (span: SourceSpanRef) => boolean) {
  const node = ir.nodes.find((node) => node.text !== null && node.text !== '' && node.nativeRefs.some(predicate))!
  return {
    ...node.nativeRefs.find(predicate)!,
    textRange: createSourceTextMap(ir).slice(node.id, 0, [...node.text!].length).span.textRange
  }
}
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

it('maps an unchanged actual workbook cell by sheet and cell address after another cell changes', async () => {
  const bytes = await xlsxFixture(2),
    zip = await JSZip.loadAsync(bytes),
    sheet = (await zip.file('xl/worksheets/sheet1.xml')!.async('string')).replace('<v>1</v></c><c r="C2"', '<v>9</v></c><c r="C2"')
  zip.file('xl/worksheets/sheet1.xml', sheet)
  const oldFile = await file('xlsx', bytes),
    newFile = await file('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    old = (await parseXlsx(oldFile.path, { nativeArtifact: true, tableStructure: true, sourceIRContext: oldFile.context })).sourceIR!,
    next = (await parseXlsx(newFile.path, { nativeArtifact: true, tableStructure: true, sourceIRContext: newFile.context })).sourceIR!,
    selected = full(old, (span) => span.location.kind === 'sheet' && span.location.sheetId === '1' && span.location.region === 'A2'),
    mapped = mapOverrideAnchor(old, next, selected)
  expect(payloadHash(oldFile.data)).not.toBe(payloadHash(newFile.data))
  expect(mapped).toMatchObject({
    state: 'mapped',
    basis: 'stable_native',
    candidate: { location: { kind: 'sheet', sheetId: '1', region: 'A2' } }
  })
})

it('refuses a changed formula even when its displayed and cached cell text is unchanged', async () => {
  const bytes = await xlsxFixture(2),
    zip = await JSZip.loadAsync(bytes),
    sheet = (await zip.file('xl/worksheets/sheet1.xml')!.async('string')).replace('<f>B2*2</f>', '<f>2</f>')
  zip.file('xl/worksheets/sheet1.xml', sheet)
  const oldFile = await file('xlsx', bytes),
    newFile = await file('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    old = (await parseXlsx(oldFile.path, { nativeArtifact: true, tableStructure: true, sourceIRContext: oldFile.context })).sourceIR!,
    next = (await parseXlsx(newFile.path, { nativeArtifact: true, tableStructure: true, sourceIRContext: newFile.context })).sourceIR!,
    selected = full(old, (span) => span.location.kind === 'sheet' && span.location.region === 'D2')
  expect(mapOverrideAnchor(old, next, selected)).toMatchObject({ state: 'conflicted', reasonCode: 'ANCHOR_CONTENT_CHANGED' })
})

it('uses real typed string-key paths for unchanged JSON fields while keeping ordinal array items unmapped after a source edit', async () => {
  const old = await structured('{"target":"KEEP","other":"before","rows":["KEEP"]}'),
    next = await structured('{"other":"after","target":"KEEP","rows":["KEEP","new"]}'),
    named = full(old, (span) => span.location.kind === 'field' && span.location.fieldPath.at(-1) === 'target'),
    ordinal = full(old, (span) => span.location.kind === 'field' && span.location.fieldPath.at(-1) === 0)
  expect(mapOverrideAnchor(old, next, named)).toMatchObject({ state: 'mapped', basis: 'stable_native' })
  expect(mapOverrideAnchor(old, next, ordinal)).toMatchObject({ state: 'orphaned', reasonCode: 'STABLE_NATIVE_IDENTITY_UNAVAILABLE' })
})

it('never resolves a repeated JSON key by filtering to the only remaining equal value', async () => {
  const old = await structured('{"dup":"KEEP","dup":"OTHER"}'),
    next = await structured('{"dup":"KEEP"}'),
    node = old.nodes.find((node) => node.field?.value === 'KEEP')!,
    anchor = createSourceTextMap(old).slice(node.id, 0, [...node.text!].length).span
  expect(mapOverrideAnchor(old, next, anchor).state).toBe('conflicted')
})

it('retains legacy XML record anchors when adding field paths without promoting ordinal paths across source edits', async () => {
  const input = await file('xml', '<orders><order id="001"><v>KEEP</v></order><order id="002"><v>OTHER</v></order></orders>'),
    parsed = await parseCode(input.path, 'xml', { nativeArtifact: true }),
    old = adaptNativeDocument(parsed.nativeArtifact, input.context),
    next = buildCodeUnits(parsed.nativeArtifact, context(input.data)).sourceIR,
    selected = full(old, (span) => span.location.kind === 'native'),
    mapped = mapOverrideAnchor(old, next, selected),
    field = full(next, (span) => span.location.kind === 'field' && span.location.fieldPath.at(-1) === '@_id')
  expect(mapped).toMatchObject({ state: 'mapped', basis: 'same_artifact', candidate: { location: { kind: 'native' } } })
  if (mapped.state !== 'mapped') throw new Error('Legacy XML record mapping unavailable')
  expect(createSourceTextMap(next).resolve(mapped.candidate).text).toBe('001')
  expect(field.location).toMatchObject({ fieldPath: ['orders', 0, 'order', 0, '@_id'], start: 0, end: 3 })
  const changed = await file(
      'xml',
      '<orders><order id="new"/><order id="001"><v>KEEP</v></order><order id="002"><v>OTHER</v></order></orders>'
    ),
    different = (await parseCode(changed.path, 'xml', { nativeArtifact: true, codeStructure: true, sourceIRContext: changed.context }))
      .sourceIR!
  expect(mapOverrideAnchor(next, different, field)).toMatchObject({ state: 'orphaned', reasonCode: 'STABLE_NATIVE_IDENTITY_UNAVAILABLE' })
})

it('maps a real pinned-grammar named symbol across a source insertion without using old byte offsets as identity', async () => {
  const old = await syntaxSource('export function target(value: number) { return value + 1; }\n'),
    next = await syntaxSource('// inserted source comment\nexport function target(value: number) { return value + 1; }\n'),
    selected = full(old.sourceIR, (span) => span.location.kind === 'code' && span.location.symbol === 'target'),
    mapped = mapOverrideAnchor(old.sourceIR, next.sourceIR, selected, {
      oldArtifactBytes: old.artifactBytes,
      newArtifactBytes: next.artifactBytes
    })
  expect(mapped).toMatchObject({ state: 'mapped', candidate: { location: { kind: 'code', symbol: 'target', lineStart: 2 } } })
})

it('uses verified original-media time ranges only while the actual media snapshot stays unchanged', () => {
  const bytes = Buffer.from('engineering-original-media-bytes'),
    observation = (second: string) => ({
      origin: 'asr',
      engine: { name: 'isolated-observation-fixture', version: '1' },
      capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
      cues: [
        { key: 'cue-1', text: 'KEEP', startMs: 1000, endMs: 2000, timePrecision: 'segment' },
        { key: 'cue-2', text: second, startMs: 3000, endMs: 4000, timePrecision: 'segment' }
      ]
    }),
    old = buildMediaUnits(createMediaArtifact(bytes, observation('before')), context(bytes)).sourceIR,
    next = buildMediaUnits(createMediaArtifact(bytes, observation('after')), context(bytes)).sourceIR,
    changed = Buffer.from('changed-engineering-media'),
    differentMedia = buildMediaUnits(createMediaArtifact(changed, observation('after')), context(changed)).sourceIR,
    selected = full(old, (span) => span.location.kind === 'media' && span.location.startMs === 1000)
  // These observations do not attest an ASR model; only immutable native time/text correspondence is tested.
  expect(mapOverrideAnchor(old, next, selected)).toMatchObject({ state: 'mapped', basis: 'stable_native' })
  expect(mapOverrideAnchor(old, differentMedia, selected).state).toBe('orphaned')
})

it('uses actual slide-local shape coordinates across parser modes only for the identical presentation snapshot', async () => {
  const zip = await JSZip.loadAsync(await pptxFixture(1))
  zip.file(
    'ppt/presentation.xml',
    '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="r1"/></p:sldIdLst></p:presentation>'
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    '<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'
  )
  const xml = (await zip.file('ppt/slides/slide1.xml')!.async('string'))
    .replace('<p:nvSpPr>', '<p:nvSpPr><p:cNvPr id="2" name="title"/>')
    .replace('<p:sp><p:txBody>', '<p:sp><p:nvSpPr><p:cNvPr id="3" name="body"/></p:nvSpPr><p:txBody>')
  zip.file('ppt/slides/slide1.xml', xml)
  const input = await file('pptx', await zip.generateAsync({ type: 'nodebuffer' })),
    old = (await parsePptx(input.path, { nativeArtifact: true, sourceIRContext: input.context })).sourceIR!,
    next = (await parsePptx(input.path, { nativeArtifact: true, documentStructure: true, sourceIRContext: context(input.data) })).sourceIR!,
    selected = full(old, (span) => span.location.kind === 'slide' && span.location.shapeId === '3')
  expect(old.artifactHash).not.toBe(next.artifactHash)
  expect(mapOverrideAnchor(old, next, selected)).toMatchObject({
    state: 'mapped',
    candidate: { location: { kind: 'slide', shapeId: '3' } }
  })
  zip.file('ppt/slides/slide1.xml', xml.replace('标题 1', 'Changed title'))
  const changed = await file('pptx', await zip.generateAsync({ type: 'nodebuffer' })),
    newSnapshot = (await parsePptx(changed.path, { nativeArtifact: true, sourceIRContext: changed.context })).sourceIR!
  expect(mapOverrideAnchor(old, newSnapshot, selected).state).toBe('orphaned')
})

it.each([
  [
    'namespace First { export function target(value: number) { return value + 1; } }\n',
    'namespace Second { export function target(value: number) { return value + 1; } }\n',
    false
  ],
  [
    'namespace First { export function target(value: number) { return value + 1; } }\n',
    '// unrelated insertion\nnamespace First { export function target(value: number) { return value + 1; } }\n',
    true
  ],
  [
    'function outer() { return () => { function target(value: number) { return value + 1; } }; }\n',
    '// insertion\nfunction outer() { return () => { function target(value: number) { return value + 1; } }; }\n',
    false
  ],
  [
    'const first = function named() { function target() { return 1; } };\n',
    'const second = function named() { function target() { return 1; } };\n',
    false
  ],
  [
    '\ufeffnamespace First { export function target() { return "😀"; } }\r\n',
    '\ufeff// 注释\r\nnamespace First { export function target() { return "😀"; } }\r\n',
    true
  ]
] as const)('requires complete actual lexical scope before inheriting a named code symbol (case %#)', async (before, after, accepted) => {
  const old = await syntaxSource(before),
    next = await syntaxSource(after),
    selected = full(old.sourceIR, (span) => span.location.kind === 'code' && span.location.symbol === 'target'),
    mapped = mapOverrideAnchor(old.sourceIR, next.sourceIR, selected, {
      oldArtifactBytes: old.artifactBytes,
      newArtifactBytes: next.artifactBytes
    })
  expect(mapped.state === 'mapped').toBe(accepted)
})

it('never treats missing or wrong immutable code artifacts as lexical scope proof across source snapshots', async () => {
  const old = await syntaxSource('export function target() { return 1; }\n'),
    next = await syntaxSource('// insertion\nexport function target() { return 1; }\n'),
    selected = full(old.sourceIR, (span) => span.location.kind === 'code' && span.location.symbol === 'target')
  expect(mapOverrideAnchor(old.sourceIR, next.sourceIR, selected).state).not.toBe('mapped')
  expect(
    mapOverrideAnchor(old.sourceIR, next.sourceIR, selected, { oldArtifactBytes: next.artifactBytes, newArtifactBytes: old.artifactBytes })
      .state
  ).not.toBe('mapped')
})
