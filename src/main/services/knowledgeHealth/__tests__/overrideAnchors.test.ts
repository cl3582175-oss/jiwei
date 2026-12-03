import { expect, it, vi } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { jsonToYState } from '../../../lib/yjson'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { payloadHash } from '../../../db/derivedPayloads'
import type { SourceIR, SourceSpanRef } from '@shared/ragCore'
import type { DocNode } from '@shared/types'
import { DOC_FIELD } from '@shared/types'
import * as Y from 'yjs'

type Mapping =
  { state: 'mapped'; candidate: SourceSpanRef; basis: string } | { state: 'conflicted' | 'orphaned'; candidate: null; reasonCode: string }
async function api() {
  const module = await vi.importActual<{ mapOverrideAnchor(oldIR: SourceIR, newIR: SourceIR, anchor: SourceSpanRef): Mapping }>(
    '../overrideAnchors'
  )
  expect(module?.mapOverrideAnchor, 'source-native verified reparse mapping must exist').toBeTypeOf('function')
  return module!.mapOverrideAnchor
}
const p = (text: string, id?: string): DocNode => ({
  type: 'paragraph',
  ...(id ? { attrs: { id } } : {}),
  content: [{ type: 'text', text }]
})
function parse(content: DocNode[], options: { state?: Uint8Array; profile?: string } = {}) {
  const state = options.state ?? jsonToYState({ type: 'doc', content }),
    artifact = createNativeNoteArtifact('note', state),
    parsed = buildNativeUnits(artifact, {
      rootRef: { vaultId: 'rebase-engineering', entityType: 'note', entityId: 'note' },
      snapshotHash: payloadHash(state),
      parserProfileId: options.profile ?? uuidv7(),
      revisionId: uuidv7()
    })
  return { ...parsed, state }
}
function anchor(ir: SourceIR, text: string, start = 0, end = [...text].length) {
  const node = ir.nodes.find((node) => node.text === text)!
  return createSourceTextMap(ir).slice(node.id, start, end).span
}

it('maps the same actual artifact into fresh revision/unit IDs without rewriting either source', async () => {
  const map = await api(),
    old = parse([p('原件😀内容', 'stable')]),
    next = parse([], { state: old.state, profile: old.sourceIR.parserProfileId }),
    selected = anchor(old.sourceIR, '原件😀内容'),
    before = JSON.stringify([old.sourceIR, next.sourceIR]),
    result = map(old.sourceIR, next.sourceIR, selected)
  expect(selected.unitId).not.toBe(anchor(next.sourceIR, '原件😀内容').unitId)
  expect(result).toMatchObject({
    state: 'mapped',
    basis: 'same_artifact',
    candidate: { revisionId: next.sourceIR.nodes[0].nativeRefs[0].revisionId, unitId: anchor(next.sourceIR, '原件😀内容').unitId }
  })
  expect(JSON.stringify([old.sourceIR, next.sourceIR])).toBe(before)
})

it('uses a real stable block plus unchanged local hash across insertion and parser profile changes', async () => {
  const map = await api(),
    old = parse([p('same repeated paragraph', 'stable-target')]),
    next = parse([p('inserted', 'new'), p('same repeated paragraph', 'stable-target'), p('same repeated paragraph', 'other')]),
    result = map(old.sourceIR, next.sourceIR, anchor(old.sourceIR, 'same repeated paragraph')),
    target = next.sourceIR.nodes.find(
      (node) =>
        node.text === 'same repeated paragraph' &&
        node.nativeRefs[0].location.kind === 'native' &&
        node.nativeRefs[0].location.blockId === 'stable-target'
    )!
  expect(result).toMatchObject({ state: 'mapped', basis: 'stable_native', candidate: { unitId: target.id } })
})

it('maps an unchanged codepoint subrange by verified local context inside an edited stable block', async () => {
  const map = await api(),
    old = parse([p('前缀😀 TARGET 后缀', 'stable')]),
    next = parse([p('前缀😀 TARGET 后缀追加', 'stable')]),
    selected = anchor(old.sourceIR, '前缀😀 TARGET 后缀', 4, 10),
    result = map(old.sourceIR, next.sourceIR, selected)
  expect(createSourceTextMap(old.sourceIR).resolve(selected).text).toBe('TARGET')
  expect(result.state).toBe('mapped')
  if (result.state === 'mapped') expect(createSourceTextMap(next.sourceIR).resolve(result.candidate).text).toBe('TARGET')
})

it('does not choose the first of repeated text and context matches inside a stable block', async () => {
  const map = await api(),
    old = parse([p('prefix TARGET suffix', 'stable')]),
    next = parse([p('prefix TARGET suffix prefix TARGET suffix', 'stable')]),
    result = map(old.sourceIR, next.sourceIR, anchor(old.sourceIR, 'prefix TARGET suffix', 7, 13))
  expect(result).toEqual({ state: 'conflicted', candidate: null, reasonCode: 'ANCHOR_AMBIGUOUS' })
})

it('keeps changed content conflicted and missing native identity orphaned instead of text-only matching', async () => {
  const map = await api(),
    old = parse([p('old fact', 'stable')]),
    changed = parse([p('new fact', 'stable')]),
    renamed = parse([p('old fact', 'different-id')]),
    selected = anchor(old.sourceIR, 'old fact')
  expect(map(old.sourceIR, changed.sourceIR, selected)).toEqual({
    state: 'conflicted',
    candidate: null,
    reasonCode: 'ANCHOR_CONTENT_CHANGED'
  })
  expect(map(old.sourceIR, renamed.sourceIR, selected)).toEqual({
    state: 'orphaned',
    candidate: null,
    reasonCode: 'STABLE_NATIVE_IDENTITY_MISSING'
  })
})

it('does not treat generated Yjs-path record pointers as stable identities after a source change', async () => {
  const missingIds = (texts: string[]) => {
    const document = new Y.Doc()
    try {
      const elements = texts.map((text) => {
        const paragraph = new Y.XmlElement('paragraph'),
          value = new Y.XmlText()
        value.insert(0, text)
        paragraph.insert(0, [value])
        return paragraph
      })
      document.getXmlFragment(DOC_FIELD).insert(0, elements)
      return Y.encodeStateAsUpdate(document)
    } finally {
      document.destroy()
    }
  }
  const map = await api(),
    old = parse([], { state: missingIds(['pointer only']) }),
    next = parse([], { state: missingIds(['inserted', 'pointer only']) }),
    selected = anchor(old.sourceIR, 'pointer only')
  expect(selected.location.kind).toBe('native')
  if (selected.location.kind === 'native') expect(selected.location.blockId).toBeUndefined()
  expect(map(old.sourceIR, next.sourceIR, selected)).toEqual({
    state: 'orphaned',
    candidate: null,
    reasonCode: 'STABLE_NATIVE_IDENTITY_UNAVAILABLE'
  })
})

it('does not select a valid occurrence while an indistinguishable matching occurrence has lower precision', async () => {
  const map = await api(),
    old = parse([p('duplicate', 'stable')]),
    next = parse([
      {
        type: 'paragraph',
        attrs: { id: 'stable' },
        content: [{ type: 'text', text: 'duplicate' }, { type: 'hardBreak' }, { type: 'text', text: 'duplicate' }]
      }
    ]),
    selected = anchor(old.sourceIR, 'duplicate'),
    matches = next.sourceIR.nodes.filter((node) => node.text === 'duplicate')
  expect(matches).toHaveLength(2)
  for (const ref of matches[1].nativeRefs) ref.location.precision = 'source'
  for (const sourceMap of next.sourceIR.sourceMaps)
    if (sourceMap.nativeSpan.unitId === matches[1].id) sourceMap.nativeSpan.location.precision = 'source'
  expect(map(old.sourceIR, next.sourceIR, selected).state).toBe('conflicted')
})

it('refuses duplicate native IDs or lower locating precision without inventing a replacement', async () => {
  const map = await api(),
    old = parse([p('unchanged', 'stable')]),
    duplicates = parse([p('unchanged', 'stable'), p('unchanged', 'stable')]),
    next = parse([p('unchanged', 'stable')]),
    selected = anchor(old.sourceIR, 'unchanged')
  expect(map(old.sourceIR, duplicates.sourceIR, selected).state).toBe('conflicted')
  for (const node of next.sourceIR.nodes) for (const ref of node.nativeRefs) ref.location.precision = 'source'
  for (const sourceMap of next.sourceIR.sourceMaps) sourceMap.nativeSpan.location.precision = 'source'
  expect(map(old.sourceIR, next.sourceIR, selected)).toEqual({
    state: 'conflicted',
    candidate: null,
    reasonCode: 'LOCATION_PRECISION_LOWER'
  })
})

it('rejects wrong old range hash and cross-source revisions before proposing targets', async () => {
  const map = await api(),
    old = parse([p('original', 'stable')]),
    next = parse([p('original', 'stable')]),
    selected = anchor(old.sourceIR, 'original')
  expect(map(old.sourceIR, next.sourceIR, { ...selected, textRange: { ...selected.textRange!, rangeHash: '0'.repeat(64) } })).toEqual({
    state: 'conflicted',
    candidate: null,
    reasonCode: 'ORIGINAL_ANCHOR_INVALID'
  })
  const foreign = { ...next.sourceIR, rootRef: { ...next.sourceIR.rootRef, entityId: 'other' } }
  expect(map(old.sourceIR, foreign, selected)).toEqual({ state: 'conflicted', candidate: null, reasonCode: 'SOURCE_MISMATCH' })
})

it('requires actual non-text content proof when the whole artifact changed', async () => {
  const image: DocNode = { type: 'image', attrs: { id: 'image', src: 'jiwei://asset/' + 'a'.repeat(64) } },
    map = await api(),
    old = parse([image]),
    next = parse([image, p('unrelated', 'extra')]),
    selected = old.sourceIR.nodes.find((node) => node.kind === 'image')!.nativeRefs[0]
  expect(map(old.sourceIR, next.sourceIR, selected)).toEqual({
    state: 'conflicted',
    candidate: null,
    reasonCode: 'NON_TEXT_CONTENT_PROOF_UNAVAILABLE'
  })
})

it('does not promote source-owned parser block labels to stable original note identities', async () => {
  const map = await api(),
    old = parse([p('same fact', 'parser-label')]),
    next = parse([p('inserted', 'extra'), p('same fact', 'parser-label')]),
    sourceOwned = (ir: SourceIR): SourceIR =>
      JSON.parse(JSON.stringify(ir, (key, value) => (key === 'rootRef' ? { ...value, entityType: 'source' } : value))),
    oldIR = sourceOwned(old.sourceIR),
    newIR = sourceOwned(next.sourceIR),
    selected = anchor(oldIR, 'same fact')
  expect(map(oldIR, newIR, selected)).toEqual({ state: 'orphaned', candidate: null, reasonCode: 'STABLE_NATIVE_IDENTITY_UNAVAILABLE' })
})

it('does not map two indistinguishable old occurrences onto a single surviving occurrence', async () => {
  const map = await api(),
    old = parse([
      {
        type: 'paragraph',
        attrs: { id: 'stable' },
        content: [{ type: 'text', text: 'duplicate' }, { type: 'hardBreak' }, { type: 'text', text: 'duplicate' }]
      }
    ]),
    next = parse([p('duplicate', 'stable')]),
    textMap = createSourceTextMap(old.sourceIR),
    matches = old.sourceIR.nodes.filter((node) => node.text === 'duplicate')
  expect(matches).toHaveLength(2)
  for (const node of matches)
    expect(map(old.sourceIR, next.sourceIR, textMap.slice(node.id, 0, 9).span)).toMatchObject({
      state: 'conflicted',
      candidate: null,
      reasonCode: 'ANCHOR_AMBIGUOUS'
    })
})

it('bounds synchronous scanning of long overlapping matches that fail the source context', async () => {
  const map = await api(),
    length = 200000,
    old = parse([p('b' + 'a'.repeat(length), 'stable')]),
    next = parse([p('a'.repeat(length * 2), 'stable')]),
    selected = anchor(old.sourceIR, 'b' + 'a'.repeat(length), 1, length + 1),
    started = performance.now(),
    result = map(old.sourceIR, next.sourceIR, selected),
    duration = performance.now() - started
  expect(result).toEqual({ state: 'conflicted', candidate: null, reasonCode: 'ANCHOR_CONTENT_CHANGED' })
  expect(duration, 'a sub-megabyte anchor must not block the main thread for seconds').toBeLessThan(1500)
}, 20000)
