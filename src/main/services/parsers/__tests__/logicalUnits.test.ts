import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import {
  EmbeddingProfileSchema,
  ProseBoundaryPolicySchema,
  SemanticUnitSchema,
  semanticUnitSourceSpans,
  type SemanticUnit,
  type SourceIR,
  type SourceSpanRef,
  type ProseBoundaryPolicy,
  type EmbeddingProfile
} from '../../../../shared/ragCore'
import type { ProseModelSession } from '../prose'
import type { DocNode } from '../../../../shared/types'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { jsonToYState } from '../../../lib/yjson'
import { createNativeNoteArtifact, buildNativeUnits } from '../nativeUnits'
import { buildRetrievalProjections } from '../../ai/projections'
import { qualifyUnit } from '../../ai/representationEncoding'

type Constraint = {
  id: string
  operationId: string
  baseRevisionId: string
  anchors: SourceSpanRef[]
  beforeHash: string
  intent: { type: 'must_link'; spans: SourceSpanRef[] } | { type: 'must_separate'; left: SourceSpanRef; right: SourceSpanRef }
}
interface Request {
  sourceIR: SourceIR
  semanticUnits: SemanticUnit[]
  recipeId: string
  revisionId: string
  constraints: Constraint[]
}
type Result =
  | { status: 'ready'; units: SemanticUnit[]; semanticState: 'unavailable' | 'suggested' | 'partial' | 'not_applicable' }
  | { status: 'conflict'; units: null; conflicts: { constraintIds: string[]; reasonCode: string }[] }
async function api() {
  const value = await vi
    .importActual<{
      deriveLogicalUnits(
        input: Request,
        session: {
          assertCurrent(): void
          prose?: {
            policy: ProseBoundaryPolicy
            profile: EmbeddingProfile
            profileHash: string
            sourceFamily: 'native_note'
            model: ProseModelSession
          }
        }
      ): Promise<Result>
    }>('../logicalUnits')
    .catch(() => null)
  expect(value?.deriveLogicalUnits, 'source-bound logical boundary planning must exist').toBeTypeOf('function')
  return value!
}
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
const session = { assertCurrent() {} }
function source(content: DocNode[]): Request & { state: Uint8Array } {
  const state = jsonToYState({ type: 'doc', content }),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(createNativeNoteArtifact('source', state), {
      rootRef: { vaultId: 'logical-boundary-engineering', entityType: 'note', entityId: 'source' },
      snapshotHash: sha(state),
      parserProfileId: uuidv7(),
      revisionId
    })
  return { ...parsed, state, revisionId, recipeId: uuidv7(), constraints: [] }
}
function note(paragraphs: string[], cornell = false, withImage = false): Request & { state: Uint8Array } {
  const nodes = paragraphs.map((text, i) => ({
    type: 'paragraph',
    attrs: { id: 'p-' + i },
    content: [{ type: 'text', text }]
  }))
  return source(
    cornell
      ? [
          {
            type: 'cornellRow',
            attrs: { id: 'row' },
            content: [
              { type: 'cornellCue', content: [{ type: 'text', text: 'ORIGINAL_CUE' }] },
              { type: 'cornellBody', content: nodes }
            ]
          }
        ]
      : withImage
        ? [nodes[0], { type: 'image', attrs: { id: 'image', src: 'jiwei://asset/' + 'a'.repeat(64) } }, ...nodes.slice(1)]
        : nodes
  )
}
function range(input: Request, text: string, start = 0, end = [...text].length): SourceSpanRef {
  const node = input.sourceIR.nodes.find((value) => value.text === text)!
  return createSourceTextMap(input.sourceIR).slice(node.id, start, end).span
}
function constraint(input: Request, anchors: SourceSpanRef[], intent: Constraint['intent']): Constraint {
  const map = createSourceTextMap(input.sourceIR)
  return {
    id: uuidv7(),
    operationId: uuidv7(),
    baseRevisionId: input.revisionId,
    anchors,
    beforeHash: sha(anchors.map((span) => map.resolve(span).text).join('')),
    intent
  }
}
function content(input: Request, units: SemanticUnit[]): string[] {
  const map = createSourceTextMap(input.sourceIR)
  return units
    .filter((unit) => unit.projectionRole === 'content')
    .map((unit) => unit.orderedSpans.map((span) => map.resolve(span).text).join(''))
}
async function project(input: Request, units: SemanticUnit[], capacity = 128) {
  return buildRetrievalProjections(
    {
      ...input,
      semanticUnits: units,
      sourceEpoch: 1,
      policyEpoch: 1,
      title: '',
      profile: {
        id: uuidv7(),
        model: { mode: 'local', modelId: 'engineering-counter', artifactHash: 'a'.repeat(64) },
        adapter: 'engineering',
        adapterVersion: '1',
        normalizationVersion: '1',
        serializationVersion: '1',
        queryInstruction: '',
        documentInstruction: '',
        titleTemplate: '',
        contextTemplate: '',
        tokenizer: { id: 'engineering-bytes', version: '1', artifactHash: null, specialTokenRules: 'none' },
        maxInputTokens: { state: 'known', value: capacity },
        outputDimension: 2,
        distanceMetric: 'cosine',
        normalize: true,
        mrl: { enabled: false }
      }
    },
    { ...session, count: async (text) => ({ state: 'known', value: Buffer.byteLength(text) }) }
  )
}

it('keeps complete structural paragraphs and reports unconfigured semantics without changing the original', async () => {
  const input = note(['Dr. Li paid 3.14. “下一句😀。”\r\n最后事实。']),
    before = JSON.stringify(input),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected conflict')
  expect(result.semanticState).toBe('unavailable')
  const paragraph = result.units.find((unit) => unit.kind === 'paragraph')!
  expect(paragraph).toMatchObject({
    unitId: input.semanticUnits.find((unit) => unit.kind === 'paragraph')!.unitId,
    boundaryEvidence: { semantic: { state: 'unavailable', reasonCode: 'PROSE_POLICY_UNCONFIGURED' } }
  })
  expect(JSON.stringify(input)).toBe(before)
})

it('honors an exact manual code-point split without a model and retires every inline alias', async () => {
  const input = note(['甲😀。\r\n乙。']),
    whole = range(input, '甲😀。\r\n乙。'),
    left = range(input, '甲😀。\r\n乙。', 0, 5),
    right = range(input, '甲😀。\r\n乙。', 5, 7)
  input.constraints.push(constraint(input, [whole], { type: 'must_separate', left, right }))
  const { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected conflict')
  expect(content(input, result.units)).toEqual(['甲😀。\r\n', '乙。'])
  expect(
    result.units
      .filter(
        (unit) =>
          input.semanticUnits.some((old) => old.unitId === unit.unitId) && unit.orderedSpans.some((span) => span.unitId === whole.unitId)
      )
      .every((unit) => unit.projectionRole === 'navigation')
  ).toBe(true)
  expect(
    result.units
      .filter((unit) => unit.projectionRole === 'content')
      .every((unit) => unit.manualConstraintRefs.includes(input.constraints[0].id))
  ).toBe(true)
})

it('merges adjacent paragraphs losslessly while capacity splits only physical projections', async () => {
  const input = note(['ALPHA_FIRST_FACT', 'OMEGA_LAST_FACT']),
    a = range(input, 'ALPHA_FIRST_FACT'),
    b = range(input, 'OMEGA_LAST_FACT')
  input.constraints.push(constraint(input, [a, b], { type: 'must_link', spans: [a, b] }))
  const { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected conflict')
  expect(content(input, result.units)).toEqual(['ALPHA_FIRST_FACTOMEGA_LAST_FACT'])
  const owner = result.units.find((unit) => unit.projectionRole === 'content')!
  const plan = await buildRetrievalProjections(
    {
      ...input,
      semanticUnits: result.units,
      sourceEpoch: 1,
      policyEpoch: 1,
      title: '',
      profile: {
        id: uuidv7(),
        model: { mode: 'local', modelId: 'engineering-counter', artifactHash: 'a'.repeat(64) },
        adapter: 'engineering',
        adapterVersion: '1',
        normalizationVersion: '1',
        serializationVersion: '1',
        queryInstruction: '',
        documentInstruction: '',
        titleTemplate: '',
        contextTemplate: '',
        tokenizer: { id: 'engineering-bytes', version: '1', artifactHash: null, specialTokenRules: 'none' },
        maxInputTokens: { state: 'known', value: 18 },
        outputDimension: 2,
        distanceMetric: 'cosine',
        normalize: true,
        mrl: { enabled: false }
      }
    },
    { ...session, count: async (text) => ({ state: 'known', value: Buffer.byteLength(text) }) }
  )
  expect(plan.result.data?.length).toBeGreaterThan(1)
  expect(plan.result.data?.every((projection) => projection.semanticUnitId === owner.unitId)).toBe(true)
  expect(
    plan.result.data
      ?.flatMap((projection) => projection.orderedSourceSpans)
      .map((span) => createSourceTextMap(input.sourceIR).resolve(span).text)
      .join('')
  ).toBe('ALPHA_FIRST_FACTOMEGA_LAST_FACT')
})

it('blocks contradictory manual intents in either submission order', async () => {
  const input = note(['ONE. TWO.']),
    whole = range(input, 'ONE. TWO.'),
    split = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'ONE. TWO.', 0, 5),
      right: range(input, 'ONE. TWO.', 5, 9)
    }),
    link = constraint(input, [whole], { type: 'must_link', spans: [whole] }),
    { deriveLogicalUnits } = await api()
  for (const constraints of [
    [split, link],
    [link, split]
  ]) {
    const result = await deriveLogicalUnits({ ...input, constraints }, session)
    expect(result).toMatchObject({ status: 'conflict', units: null, conflicts: [{ reasonCode: 'MANUAL_BOUNDARY_CONTRADICTION' }] })
    if (result.status === 'conflict') expect(new Set(result.conflicts[0].constraintIds)).toEqual(new Set([split.id, link.id]))
  }
})

it.each(['before_hash', 'foreign_source', 'foreign_revision', 'range_hash', 'unverified_anchor'] as const)(
  'blocks %s rather than silently discarding the manual intent',
  async (defect) => {
    const input = note(['ONE. TWO.']),
      whole = range(input, 'ONE. TWO.'),
      edit = constraint(input, [whole], { type: 'must_link', spans: [whole] })
    if (defect === 'before_hash') edit.beforeHash = '0'.repeat(64)
    if (defect === 'foreign_source') edit.anchors[0].rootRef.entityId = 'foreign'
    if (defect === 'foreign_revision') edit.baseRevisionId = uuidv7()
    if (defect === 'range_hash') edit.anchors[0].textRange!.rangeHash = '0'.repeat(64)
    if (defect === 'unverified_anchor') edit.anchors[0].location.validationStatus = 'unverified'
    const { deriveLogicalUnits } = await api(),
      result = await deriveLogicalUnits({ ...input, constraints: [edit] }, session)
    expect(result).toMatchObject({ status: 'conflict', units: null })
    if (result.status === 'conflict') expect(result.conflicts[0].constraintIds).toContain(edit.id)
  }
)

it('refuses nonadjacent paragraph links and cross-structure links', async () => {
  const input = note(['A', 'B', 'C']),
    a = range(input, 'A'),
    c = range(input, 'C'),
    { deriveLogicalUnits } = await api()
  const nonadjacent = constraint(input, [a, c], { type: 'must_link', spans: [a, c] })
  expect(await deriveLogicalUnits({ ...input, constraints: [nonadjacent] }, session)).toMatchObject({ status: 'conflict', units: null })
  const b = range(input, 'B'),
    adjacent = constraint(input, [a, b], { type: 'must_link', spans: [a, b] }),
    changed = structuredClone(input)
  changed.semanticUnits.find((unit) => unit.kind === 'paragraph' && unit.orderedSpans.some((span) => span.unitId === b.unitId))!.parent =
    a.unitId
  expect(await deriveLogicalUnits({ ...changed, constraints: [adjacent] }, session)).toMatchObject({ status: 'conflict', units: null })
})

it('keeps Cornell ownership and its original cue while semantic policy is unavailable', async () => {
  const input = note(['First body. New theme. Last body.'], true),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected conflict')
  expect(result.semanticState).toBe('not_applicable')
  const row = result.units.find((unit) => unit.kind === 'record')!
  expect(row.unitId).toBe(input.semanticUnits.find((unit) => unit.kind === 'record')!.unitId)
  expect(row.relations).toEqual(input.semanticUnits.find((unit) => unit.kind === 'record')!.relations)
  expect(result.units.filter((unit) => unit.kind === 'paragraph').every((unit) => !Object.hasOwn(unit, 'boundaryEvidence'))).toBe(true)
})

it('moves a boundary across the old paragraph edge using simultaneous split and link intent', async () => {
  const input = note(['ABCDE', 'FGHIJ']),
    a = range(input, 'ABCDE'),
    b = range(input, 'FGHIJ'),
    bLeft = range(input, 'FGHIJ', 0, 2),
    bRight = range(input, 'FGHIJ', 2, 5),
    link = constraint(input, [a, b], { type: 'must_link', spans: [a, bLeft] }),
    split = constraint(input, [a, b], { type: 'must_separate', left: bLeft, right: bRight }),
    { deriveLogicalUnits } = await api()
  for (const constraints of [
    [link, split],
    [split, link]
  ]) {
    const result = await deriveLogicalUnits({ ...input, constraints }, session)
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('unexpected conflict')
    expect(content(input, result.units)).toEqual(['ABCDEFG', 'HIJ'])
    expect(result.units.filter((unit) => unit.projectionRole === 'content').map((unit) => unit.basis)).toEqual(['human', 'human'])
  }
})

it('retains row context when a human explicitly splits its body and never fabricates native IDs', async () => {
  const input = note(['ONE. TWO.'], true),
    body = range(input, 'ONE. TWO.'),
    left = range(input, 'ONE. TWO.', 0, 5),
    right = range(input, 'ONE. TWO.', 5, 9),
    edit = constraint(input, [body], { type: 'must_separate', left, right }),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits({ ...input, constraints: [edit] }, session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected conflict')
  expect(content(input, result.units)).toEqual(['ORIGINAL_CUEONE. ', 'TWO.'])
  const nativeIds = new Set(input.sourceIR.nodes.map((node) => node.id))
  for (const unit of result.units.filter((unit) => unit.projectionRole === 'content')) {
    expect(nativeIds.has(unit.unitId)).toBe(false)
    expect(
      unit.relations.some(
        (relation) =>
          relation.type === 'requires_context' &&
          createSourceTextMap(input.sourceIR).resolve(input.semanticUnits.find((old) => old.unitId === relation.to.unitId)!.orderedSpans[0])
            .text === 'ORIGINAL_CUE'
      )
    ).toBe(true)
    expect(
      [...unit.nativeRefs, ...unit.orderedSpans, ...unit.relations.flatMap((relation) => [relation.from, relation.to])].every((span) =>
        nativeIds.has(span.unitId)
      )
    ).toBe(true)
  }
})

it('blocks manual splits through indivisible format records and rejects intent outside its before-hash anchors', async () => {
  const input = note(['VALUE_ONE', 'VALUE_TWO']),
    whole = range(input, 'VALUE_ONE'),
    edit = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'VALUE_ONE', 0, 5),
      right: range(input, 'VALUE_ONE', 5, 9)
    }),
    { deriveLogicalUnits } = await api(),
    record = structuredClone(input)
  record.sourceIR.formatFamily = 'table'
  record.semanticUnits.find((unit) => unit.kind === 'paragraph' && unit.orderedSpans.some((span) => span.unitId === whole.unitId))!.kind =
    'record'
  expect(await deriveLogicalUnits({ ...record, constraints: [edit] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_SPLIT_HARD_STRUCTURE' }]
  })
  const outside = constraint(input, [whole], { type: 'must_link', spans: [whole, range(input, 'VALUE_TWO')] })
  expect(await deriveLogicalUnits({ ...input, constraints: [outside] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_INTENT_OUTSIDE_ANCHORS' }]
  })
})

it('does not treat paragraphs separated by an unread source image as adjacent textual units', async () => {
  const input = note(['BEFORE_IMAGE', 'AFTER_IMAGE'], false, true),
    a = range(input, 'BEFORE_IMAGE'),
    b = range(input, 'AFTER_IMAGE'),
    edit = constraint(input, [a, b], { type: 'must_link', spans: [a, b] }),
    { deriveLogicalUnits } = await api()
  expect(await deriveLogicalUnits({ ...input, constraints: [edit] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_LINK_HARD_STRUCTURE' }]
  })
})

it('retains actual native table structure and rejects a cut through a cell paragraph inside a Cornell row', async () => {
  const input = source([
      {
        type: 'cornellRow',
        attrs: { id: 'row' },
        content: [
          { type: 'cornellCue', content: [] },
          {
            type: 'cornellBody',
            content: [
              {
                type: 'table',
                attrs: { id: 'table' },
                content: [
                  {
                    type: 'tableRow',
                    content: [
                      {
                        type: 'tableCell',
                        content: [{ type: 'paragraph', attrs: { id: 'cell-paragraph' }, content: [{ type: 'text', text: 'ONE. TWO.' }] }]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ]),
    whole = range(input, 'ONE. TWO.'),
    edit = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'ONE. TWO.', 0, 5),
      right: range(input, 'ONE. TWO.', 5, 9)
    }),
    { deriveLogicalUnits } = await api()
  expect(await deriveLogicalUnits({ ...input, constraints: [edit] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_SPLIT_HARD_STRUCTURE' }]
  })
  expect(input.sourceIR.nodes.map((node) => node.kind)).toEqual(expect.arrayContaining(['table', 'row', 'cell']))
})

it('keeps a native list item in its format-owned structure rather than treating its paragraph as sparse prose', async () => {
  const input = source([
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', attrs: { id: 'list-paragraph' }, content: [{ type: 'text', text: 'FIRST. SECOND.' }] }]
          }
        ]
      }
    ]),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, session)
  expect(result).toMatchObject({ status: 'ready', semanticState: 'not_applicable' })
})

it('preserves the source order of untouched neighbors and can reapply the same split without duplicating content', async () => {
  const input = note(['ONE. TWO.', 'LAST.']),
    whole = range(input, 'ONE. TWO.'),
    edit = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'ONE. TWO.', 0, 5),
      right: range(input, 'ONE. TWO.', 5, 9)
    }),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits({ ...input, constraints: [edit] }, session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected conflict')
  const plan = await project(input, result.units)
  expect(plan.inputs.map((part) => part.input.text)).toEqual(['ONE. ', 'TWO.', 'LAST.'])
  const repeated = await deriveLogicalUnits({ ...input, semanticUnits: result.units, constraints: [edit] }, session)
  expect(repeated.status).toBe('ready')
  if (repeated.status !== 'ready') throw new Error('unexpected repeated conflict')
  expect((await project(input, repeated.units)).inputs.map((part) => part.input.text)).toEqual(['ONE. ', 'TWO.', 'LAST.'])
})

it.each(['unavailable_embed', 'empty_heading'] as const)('keeps a %s as a source adjacency barrier', async (gap) => {
  const input = source([
      {
        type: 'cornellSummary',
        attrs: { id: 'summary' },
        content: [
          { type: 'paragraph', attrs: { id: 'before' }, content: [{ type: 'text', text: 'BEFORE_GAP' }] },
          { type: gap === 'unavailable_embed' ? 'embed' : 'heading', attrs: { id: 'gap', level: 1 } },
          { type: 'paragraph', attrs: { id: 'after' }, content: [{ type: 'text', text: 'AFTER_GAP' }] }
        ]
      }
    ]),
    left = range(input, 'BEFORE_GAP'),
    right = range(input, 'AFTER_GAP'),
    edit = constraint(input, [left, right], { type: 'must_link', spans: [left, right] }),
    { deriveLogicalUnits } = await api()
  expect(await deriveLogicalUnits({ ...input, constraints: [edit] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_LINK_HARD_STRUCTURE' }]
  })
})

it.each(['unavailable_embed', 'empty_heading'] as const)('does not must-link across a %s hidden inside one Cornell owner', async (gap) => {
  const input = source([
      {
        type: 'cornellRow',
        attrs: { id: 'row' },
        content: [
          { type: 'cornellCue', content: [] },
          {
            type: 'cornellBody',
            content: [
              { type: 'paragraph', attrs: { id: 'before' }, content: [{ type: 'text', text: 'BEFORE_GAP' }] },
              { type: gap === 'unavailable_embed' ? 'embed' : 'heading', attrs: { id: 'gap', level: 1 } },
              { type: 'paragraph', attrs: { id: 'after' }, content: [{ type: 'text', text: 'AFTER_GAP' }] }
            ]
          }
        ]
      }
    ]),
    left = range(input, 'BEFORE_GAP'),
    right = range(input, 'AFTER_GAP'),
    edit = constraint(input, [left, right], { type: 'must_link', spans: [left, right] }),
    { deriveLogicalUnits } = await api()
  expect(await deriveLogicalUnits({ ...input, constraints: [edit] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_LINK_HARD_STRUCTURE' }]
  })
})

it('retains a native uncertainty barrier when coverage gaps use source ranges instead of extracted leaf identities', async () => {
  const input = source([
      { type: 'paragraph', attrs: { id: 'before' }, content: [{ type: 'text', text: 'BEFORE_GAP' }] },
      { type: 'embed', attrs: { id: 'unreadable' } },
      { type: 'paragraph', attrs: { id: 'after' }, content: [{ type: 'text', text: 'AFTER_GAP' }] }
    ]),
    left = range(input, 'BEFORE_GAP'),
    right = range(input, 'AFTER_GAP'),
    edit = constraint(input, [left, right], { type: 'must_link', spans: [left, right] }),
    { deriveLogicalUnits } = await api()
  expect(input.sourceIR.issues.some((issue) => issue.code === 'NATIVE_EMBED_TEXT_UNAVAILABLE')).toBe(true)
  input.sourceIR.contentInventory.unavailable.spans = []
  input.sourceIR.contentInventory.unknown.spans = [input.sourceIR.nodes[0].nativeRefs[0]]
  expect(await deriveLogicalUnits({ ...input, constraints: [edit] }, session)).toMatchObject({
    status: 'conflict',
    units: null,
    conflicts: [{ reasonCode: 'MANUAL_LINK_HARD_STRUCTURE' }]
  })
})

it('can merge a split tail with its untouched next sibling and matches replay against the immutable base', async () => {
  const input = note(['ABCDE', 'FGHIJ']),
    a = range(input, 'ABCDE'),
    b = range(input, 'FGHIJ'),
    split = constraint(input, [a], { type: 'must_separate', left: range(input, 'ABCDE', 0, 3), right: range(input, 'ABCDE', 3, 5) }),
    tail = range(input, 'ABCDE', 3, 5),
    link = constraint(input, [tail, b], { type: 'must_link', spans: [tail, b] }),
    { deriveLogicalUnits } = await api(),
    first = await deriveLogicalUnits({ ...input, constraints: [split] }, session)
  if (first.status !== 'ready') throw new Error('unexpected first split conflict')
  for (const semanticUnits of [first.units, input.semanticUnits]) {
    const result = await deriveLogicalUnits({ ...input, semanticUnits, constraints: [split, link] }, session)
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('unexpected sequential merge conflict')
    const plan = await project(input, result.units),
      map = createSourceTextMap(input.sourceIR)
    expect(plan.result.data?.map((projection) => projection.orderedSourceSpans.map((span) => map.resolve(span).text).join(''))).toEqual([
      'ABC',
      'DEFGHIJ'
    ])
    const merged = result.units.find(
      (unit) => unit.projectionRole === 'content' && unit.orderedSpans.some((span) => span.unitId === b.unitId)
    )!
    expect(merged.parent).toBe(input.semanticUnits.find((unit) => unit.kind === 'paragraph')!.parent)
  }
})

it('can split a previous Cornell body slice again using native structure, with the same result as full intent replay', async () => {
  const input = note(['AAA BBB CCC'], true),
    whole = range(input, 'AAA BBB CCC'),
    firstSplit = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'AAA BBB CCC', 0, 4),
      right: range(input, 'AAA BBB CCC', 4, 11)
    }),
    nextSplit = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'AAA BBB CCC', 4, 8),
      right: range(input, 'AAA BBB CCC', 8, 11)
    }),
    { deriveLogicalUnits } = await api(),
    first = await deriveLogicalUnits({ ...input, constraints: [firstSplit] }, session)
  if (first.status !== 'ready') throw new Error('unexpected first Cornell split conflict')
  for (const semanticUnits of [first.units, input.semanticUnits]) {
    const result = await deriveLogicalUnits({ ...input, semanticUnits, constraints: [firstSplit, nextSplit] }, session)
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('unexpected sequential Cornell split conflict')
    expect(content(input, result.units)).toEqual(['ORIGINAL_CUEAAA ', 'BBB ', 'CCC'])
    expect(
      result.units
        .filter((unit) => unit.projectionRole === 'content')
        .every((unit) => unit.relations.some((edge) => edge.type === 'requires_context'))
    ).toBe(true)
  }
})

// Pure planning fixture, not a calibration/permission grant. The main producer
// must load actual frozen independent labels before supplying this capability.
function semanticSession() {
  const profile = EmbeddingProfileSchema.parse({
      id: uuidv7(),
      model: { mode: 'local', artifactHash: 'a'.repeat(64), modelId: 'engineering-vectors' },
      adapter: 'engineering',
      adapterVersion: '1',
      normalizationVersion: '1',
      serializationVersion: '1',
      queryInstruction: '',
      documentInstruction: 'doc:',
      titleTemplate: '',
      contextTemplate: '',
      tokenizer: { id: 'engineering-bytes', version: '1', artifactHash: null, specialTokenRules: 'two-markers' },
      maxInputTokens: { state: 'known', value: 200 },
      outputDimension: 2,
      distanceMetric: 'cosine',
      normalize: true,
      mrl: { enabled: false }
    }),
    profileHash = sha(JSON.stringify(profile)),
    policy = ProseBoundaryPolicySchema.parse({
      version: 'sentence-group-v1',
      sourceFamily: 'native_note',
      profileId: profile.id,
      profileHash,
      segmentation: {
        algorithm: 'intl-sentence-v1',
        locale: 'en',
        abbreviations: [],
        runtime: { node: process.versions.node, v8: process.versions.v8, icu: process.versions.icu, unicode: process.versions.unicode }
      },
      groupSentences: 1,
      criterion: { version: 'cosine-hysteresis-v1', splitAtMost: 0.25, continueAtLeast: 0.75, merge: 'compatible_siblings' },
      calibration: {
        datasetVersionId: uuidv7(),
        collectionHash: 'b'.repeat(64),
        labelManifestHash: 'c'.repeat(64),
        observations: [0.25, 0.75].map((similarity) => ({
          caseId: uuidv7(),
          left: { start: 0, end: 1, actualInputHash: 'd'.repeat(64), tokens: 1 },
          right: { start: 0, end: 1, actualInputHash: 'e'.repeat(64), tokens: 1 },
          similarity
        }))
      }
    }),
    sent: string[] = [],
    counted: string[] = [],
    vectors: Record<string, number[]> = { 'doc:Alpha. ': [1, 0], 'doc:Beta. ': [0, 1], 'doc:Gamma.': [0, 1] }
  const model: ProseModelSession = {
    assertCurrent() {},
    count: async (text) => {
      counted.push(text)
      return { state: 'known', value: Buffer.byteLength(text) + 2 }
    },
    embed: async (texts) =>
      texts.map((text) => {
        if (!vectors[text]) throw new Error('unexpected engineering model input')
        sent.push(text)
        return vectors[text]
      })
  }
  return {
    sent,
    counted,
    session: { assertCurrent() {}, prose: { policy, profile, profileHash, sourceFamily: 'native_note' as const, model } }
  }
}

it('applies local sentence-group suggestions as source-mapped logical units and keeps model evidence separate from source facts', async () => {
  const input = note(['Alpha. Beta. Gamma.']),
    before = JSON.stringify(input),
    semantic = semanticSession(),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, semantic.session)
  expect(result).toMatchObject({ status: 'ready', semanticState: 'suggested' })
  if (result.status !== 'ready') throw new Error('unexpected semantic conflict')
  expect(content(input, result.units)).toEqual(['Alpha. ', 'Beta. Gamma.'])
  const pieces = result.units.filter((unit) => unit.projectionRole === 'content')
  expect(pieces.map((unit) => unit.basis)).toEqual(['semantic', 'semantic'])
  expect(pieces[0].boundaryEvidence?.semantic).toMatchObject({
    state: 'suggested',
    policyRef: { profileId: semantic.session.prose.profile.id },
    decisions: [
      {
        proposal: 'split',
        action: 'split',
        similarity: 0,
        left: { actualInputHash: sha('doc:Alpha. '), tokens: 13, spans: [{ textRange: { start: 0, end: 7, rangeHash: sha('Alpha. ') } }] }
      }
    ]
  })
  expect(semantic.sent).toEqual(['doc:Alpha. ', 'doc:Beta. ', 'doc:Gamma.'])
  expect(JSON.stringify(input)).toBe(before)
  const plan = await project(input, result.units),
    map = createSourceTextMap(input.sourceIR)
  expect(
    plan.result.data
      ?.flatMap((projection) => projection.orderedSourceSpans)
      .map((span) => map.resolve(span).text)
      .join('')
  ).toBe('Alpha. Beta. Gamma.')
})

it('does not let a semantic split override an exact manual must-link and rejects bad manual input before sending groups', async () => {
  const input = note(['Alpha. Beta. Gamma.']),
    whole = range(input, 'Alpha. Beta. Gamma.'),
    lock = constraint(input, [whole], { type: 'must_link', spans: [whole] }),
    semantic = semanticSession(),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits({ ...input, constraints: [lock] }, semantic.session)
  expect(result).toMatchObject({ status: 'ready', semanticState: 'suggested' })
  if (result.status !== 'ready') throw new Error('unexpected manual/semantic conflict')
  expect((await project(input, result.units)).inputs.map((part) => part.input.text)).toEqual(['Alpha. Beta. Gamma.'])
  expect(result.units.find((unit) => unit.kind === 'paragraph')!.boundaryEvidence?.semantic).toMatchObject({
    decisions: expect.arrayContaining([
      expect.objectContaining({ proposal: 'split', action: 'manual_locked', manualConstraintRefs: [lock.id] })
    ])
  })
  const rejected = semanticSession()
  expect(await deriveLogicalUnits({ ...input, constraints: [{ ...lock, beforeHash: '0'.repeat(64) }] }, rejected.session)).toMatchObject({
    status: 'conflict',
    units: null
  })
  expect(rejected.sent).toEqual([])
  expect(rejected.counted).toEqual([])
})

it('merges compatible paragraph edges only on calibrated continuation and keeps a forced manual separator', async () => {
  const input = note(['Beta. ', 'Gamma.']),
    left = range(input, 'Beta. '),
    right = range(input, 'Gamma.'),
    separate = constraint(input, [left, right], { type: 'must_separate', left, right }),
    { deriveLogicalUnits } = await api(),
    merged = await deriveLogicalUnits(input, semanticSession().session)
  expect(merged).toMatchObject({ status: 'ready', semanticState: 'suggested' })
  if (merged.status !== 'ready') throw new Error('unexpected merge conflict')
  expect(content(input, merged.units)).toEqual(['Beta. Gamma.'])
  const locked = await deriveLogicalUnits({ ...input, constraints: [separate] }, semanticSession().session)
  expect(locked).toMatchObject({ status: 'ready', semanticState: 'suggested' })
  if (locked.status !== 'ready') throw new Error('unexpected separator conflict')
  expect((await project(input, locked.units)).inputs.map((part) => part.input.text)).toEqual(['Beta. ', 'Gamma.'])
})

it('keeps format-owned Cornell rows out of prose scoring even with a configured capability', async () => {
  const input = note(['Alpha. Beta. Gamma.'], true),
    semantic = semanticSession(),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, semantic.session)
  expect(result).toMatchObject({ status: 'ready', semanticState: 'not_applicable' })
  expect(semantic.sent).toEqual([])
  expect(semantic.counted).toEqual([])
})

it('preserves manual boundaries and complete original text when a whole semantic group cannot be counted', async () => {
  const input = note(['Alpha. Beta. Gamma.']),
    whole = range(input, 'Alpha. Beta. Gamma.'),
    separate = constraint(input, [whole], {
      type: 'must_separate',
      left: range(input, 'Alpha. Beta. Gamma.', 0, 13),
      right: range(input, 'Alpha. Beta. Gamma.', 13, 19)
    }),
    semantic = semanticSession(),
    { deriveLogicalUnits } = await api()
  semantic.session.prose.model.count = async () => ({ state: 'unknown', value: null, reasonCode: 'ENGINEERING_UNAVAILABLE' })
  const result = await deriveLogicalUnits({ ...input, constraints: [separate] }, semantic.session)
  expect(result).toMatchObject({ status: 'ready', semanticState: 'unavailable' })
  if (result.status !== 'ready') throw new Error('unexpected manual conflict')
  expect(content(input, result.units)).toEqual(['Alpha. Beta. ', 'Gamma.'])
  expect(semantic.sent).toEqual([])
  expect(result.units.filter((unit) => unit.projectionRole === 'content')[0].boundaryEvidence?.semantic).toMatchObject({
    state: 'unavailable',
    reasonCode: 'PROSE_TOKEN_COUNT_UNAVAILABLE'
  })
})

it('qualifies every nested score-window source reference with the rest of a versioned unit', async () => {
  const input = note(['Alpha. Beta. Gamma.']),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, semanticSession().session)
  if (result.status !== 'ready') throw new Error('unexpected semantic conflict')
  const first = result.units.find((unit) => unit.projectionRole === 'content')!,
    qualified = qualifyUnit(first, 'localized-vault')
  expect(SemanticUnitSchema.safeParse(qualified).success).toBe(true)
  expect(semanticUnitSourceSpans(qualified).every((span) => span.rootRef.vaultId === 'localized-vault')).toBe(true)
})

it('verifies score-window range hashes before projection counting', async () => {
  const input = note(['Alpha. Beta. Gamma.']),
    { deriveLogicalUnits } = await api(),
    result = await deriveLogicalUnits(input, semanticSession().session)
  if (result.status !== 'ready') throw new Error('unexpected semantic conflict')
  const changed = structuredClone(result.units),
    scored = changed.find((unit) => unit.projectionRole === 'content')!.boundaryEvidence!.semantic
  if (scored.state !== 'suggested') throw new Error('expected scored evidence')
  scored.decisions[0].left.spans[0].textRange!.rangeHash = '0'.repeat(64)
  await expect(project(input, changed)).rejects.toThrow('SOURCE_TEXT_RANGE_HASH_MISMATCH')
})

it('preserves every sentence and its adjacent decision evidence across a large generated split result', async () => {
  const sentences = Array.from({ length: 1000 }, (_, index) => `Sentence${index}. `),
    input = note([sentences.join('')]),
    semantic = semanticSession(),
    { deriveLogicalUnits } = await api()
  semantic.session.prose.model.count = async () => ({ state: 'known', value: 10 })
  semantic.session.prose.model.embed = async (texts) =>
    texts.map((text) => {
      const index = Number(text.match(/Sentence(\d+)\./)![1])
      return index % 2 ? [0, 1] : [1, 0]
    })
  const started = performance.now(),
    result = await deriveLogicalUnits(input, semantic.session)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('unexpected generated split conflict')
  const pieces = result.units.filter((unit) => unit.projectionRole === 'content')
  expect(content(input, result.units)).toEqual(sentences)
  expect(pieces).toHaveLength(1000)
  for (const [index, piece] of pieces.entries()) {
    const evidence = piece.boundaryEvidence!.semantic
    expect(evidence.state).toBe('suggested')
    if (evidence.state !== 'suggested') throw new Error('missing generated boundary evidence')
    expect(evidence.decisions).toHaveLength(index === 0 || index === 999 ? 1 : 2)
    expect(evidence.decisions.every((decision) => decision.action === 'split' && decision.proposal === 'split')).toBe(true)
  }
  process.stdout.write(
    JSON.stringify({
      measurement: 'generated-1000-sentence-split-not-real-source-performance',
      sentences: 1000,
      durationMs: performance.now() - started,
      decisionReferences: pieces.reduce((sum, piece) => {
        const evidence = piece.boundaryEvidence!.semantic
        return sum + (evidence.state === 'suggested' ? evidence.decisions.length : 0)
      }, 0)
    }) + '\n'
  )
})
