import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { EmbeddingProfile, ProjectionBuildResult, RetrievalProjection, SemanticUnit, SourceIR } from '../../../../shared/ragCore'
import { RetrievalProjectionSchema } from '../../../../shared/ragCore'
import { parseSubtitleInput } from '../../parsers/subtitleUnits'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { jsonToYState } from '../../../lib/yjson'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { parseCode } from '../../parsers/code'
import { parseCsv } from '../../parsers/csv'
import { actualCst } from '../../parsers/__tests__/cstFixture'
import { buildCodeUnits } from '../../parsers/codeUnits'
import { createNativeArtifact, readNativeArtifact } from '../../parsers/nativeDocument'
import { documentTextArtifact } from '../../parsers/documentText'
import { buildDocumentResults } from '../../parsers/documentPipeline'
import type { CountedEmbeddingInput, ExactTokenCounter } from '../tokenizer'
import { deriveLogicalUnits } from '../../parsers/logicalUnits'
import { serializeLexicalInput, LEXICAL_SERIALIZATION } from '../../../lib/lexical'

interface ProjectionRequest {
  sourceIR: SourceIR
  semanticUnits: SemanticUnit[]
  profile: EmbeddingProfile
  revisionId: string
  recipeId: string
  sourceEpoch: number
  policyEpoch: number
  title: string
}
interface Plan {
  result: ProjectionBuildResult
  inputs: { projectionId: string; input: CountedEmbeddingInput }[]
  coverage: { uncovered: { unitId: string; reasonCode: string }[]; excluded: { unitId: string; reasonCode: string }[] }
}
async function api() {
  const value = await vi
    .importActual<{
      buildRetrievalProjections(
        request: ProjectionRequest,
        session: {
          count: ExactTokenCounter
          assertCurrent(): void
        }
      ): Promise<Plan>
    }>('../projections')
    .catch(() => null)
  expect(value?.buildRetrievalProjections, 'source-mapped model projection construction must exist').toBeTypeOf('function')
  return value!
}
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
async function fileInput(extension: string, text: string) {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-projection-format-')),
    path = join(directory, 'source.' + extension),
    bytes = Buffer.from(text)
  directories.push(directory)
  await writeFile(path, bytes)
  const base = request('profile configuration only')
  return {
    path,
    bytes,
    base,
    sourceIRContext: {
      rootRef: base.sourceIR.rootRef,
      snapshotHash: sha(bytes),
      revisionId: base.revisionId,
      parserProfileId: base.sourceIR.parserProfileId
    }
  }
}
function request(text: string): ProjectionRequest {
  const source = Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\n' + text),
    revisionId = uuidv7(),
    parsed = parseSubtitleInput({
      source,
      extension: 'srt',
      sourceIRContext: {
        rootRef: { vaultId: 'projection-unit-engineering', entityType: 'source', entityId: 'original' },
        snapshotHash: sha(source.toString()),
        revisionId,
        parserProfileId: uuidv7()
      }
    })
  return {
    sourceIR: parsed.sourceIR,
    semanticUnits: parsed.semanticUnits,
    profile: {
      id: uuidv7(),
      model: { mode: 'local', artifactHash: 'a'.repeat(64), modelId: 'engineering-counter-only' },
      adapter: 'unit-test',
      adapterVersion: '1',
      normalizationVersion: '1',
      serializationVersion: 'literal-title-context-v1',
      queryInstruction: 'query: ',
      documentInstruction: 'passage: ',
      titleTemplate: 'title: {title}\n',
      contextTemplate: 'context: {context}\n',
      tokenizer: { id: 'engineering-byte-counter', version: '1', artifactHash: null, specialTokenRules: 'two-test-markers' },
      maxInputTokens: { state: 'known', value: 96 },
      outputDimension: 2,
      distanceMetric: 'cosine',
      normalize: true,
      mrl: { enabled: false }
    },
    title: 'Engineering source',
    revisionId,
    recipeId: uuidv7(),
    sourceEpoch: 1,
    policyEpoch: 1
  }
}
// Deterministic unit capacity only. Real managed-model tokenization and queue
// authorization require separate integration evidence before T031 can close.
const count: ExactTokenCounter = async (text) => ({ state: 'known', value: Buffer.byteLength(text) + 2, unit: 'tokens' })

it('puts verified outer-to-inner heading context between the document title and the original body', async () => {
  const parent = '设备维护',
    child = '石英传感器',
    body = '每隔三个月校准一次。'
  const source = Buffer.from(`# ${parent}\n\n## ${child}\n\n${body}\n`)
  const base = request('unused profile fixture')
  const { sourceIR, semanticUnits } = buildDocumentResults(documentTextArtifact(source, 'md'), {
    rootRef: base.sourceIR.rootRef,
    snapshotHash: sha(source),
    revisionId: base.revisionId,
    parserProfileId: base.sourceIR.parserProfileId,
    sourceEpoch: base.sourceEpoch,
    policyEpoch: base.policyEpoch,
    recipeId: base.recipeId,
    embeddingProfileId: null
  })
  const impl = await api()
  const plan = await impl.buildRetrievalProjections(
    {
      ...base,
      sourceIR: sourceIR.data!,
      semanticUnits: semanticUnits.data!,
      profile: { ...base.profile, maxInputTokens: { state: 'known', value: 1024 } }
    },
    { count, assertCurrent() {} }
  )
  const input = plan.inputs.find((row) => row.input.text.includes(body))?.input
  expect(input?.text).toBe(`passage: title: Engineering source\ncontext: ${parent}\n${child}\n${body}`)
  expect(input?.tokens).toMatchObject({ state: 'known', value: Buffer.byteLength(input!.text) + 2 })
})

it('keeps bare numeric document values out of verified heading context in actual projection inputs', async () => {
  const heading = '2.3 技术参数',
    values = ['170.5', '42.67'],
    source = Buffer.from(
      [
        heading,
        '品名 / 型号 / 外形尺寸 / 重量',
        '比例阀',
        'VALVE-A',
        '101X202X303',
        values[0],
        '比例阀',
        'VALVE-B',
        '326X525X182',
        values[1]
      ].join('\n\n')
    ),
    base = request('Unused profile fixture'),
    parsed = buildDocumentResults(documentTextArtifact(source, 'txt'), {
      rootRef: base.sourceIR.rootRef,
      snapshotHash: sha(source),
      revisionId: base.revisionId,
      parserProfileId: base.sourceIR.parserProfileId,
      sourceEpoch: base.sourceEpoch,
      policyEpoch: base.policyEpoch,
      recipeId: base.recipeId,
      embeddingProfileId: null
    }),
    sourceIR = parsed.sourceIR.data!,
    semanticUnits = parsed.semanticUnits.data!,
    numericIds = new Set(sourceIR.nodes.filter((node) => values.includes(node.text ?? '')).map((node) => node.id)),
    dimensions = sourceIR.nodes.find((node) => node.text === '326X525X182')!,
    impl = await api(),
    plan = await impl.buildRetrievalProjections(
      { ...base, sourceIR, semanticUnits, profile: { ...base.profile, maxInputTokens: { state: 'known', value: 4096 } } },
      { count, assertCurrent() {} }
    ),
    projections = plan.result.data!.filter((projection) => projection.semanticUnitId === dimensions.id),
    map = createSourceTextMap(sourceIR),
    inputs = new Map(plan.inputs.map((part) => [part.projectionId, part.input.text]))
  expect(projections.length).toBeGreaterThan(0)
  for (const projection of projections) {
    expect([...new Set(projection.contextRefs.map((span) => map.resolve(span).text))]).toEqual([heading])
    expect(inputs.get(projection.projectionId)).toContain('326X525X182')
    expect(inputs.get(projection.projectionId)).not.toContain('170.5')
  }
  expect(sourceIR.nodes.filter((node) => node.document?.role === 'section_header').map((node) => node.text)).toEqual([heading])
  expect(numericIds.size).toBe(2)
  for (const unit of semanticUnits) {
    if (numericIds.has(unit.unitId)) expect(unit.kind).toBe('paragraph')
    expect(unit.relations.filter((relation) => relation.type === 'requires_context' && numericIds.has(relation.to.unitId))).toEqual([])
  }
  for (const value of values) expect(plan.inputs.some((part) => part.input.text.includes(value))).toBe(true)
})

it('observes queued cancellation while traversing many navigation aliases without model requests', async () => {
  const input = request('Original navigation target'),
    original = input.semanticUnits.find((unit) => unit.kind === 'media_segment')!
  input.semanticUnits = Array.from({ length: 2000 }, () => ({
    ...structuredClone(original),
    unitId: uuidv7(),
    parent: null,
    children: [],
    relations: [],
    projectionRole: 'navigation' as const
  }))
  const impl = await api()
  let canceled = false
  const pending = setImmediate(() => {
    canceled = true
  })
  try {
    await expect(
      impl.buildRetrievalProjections(input, {
        count: async () => {
          throw new Error('NAVIGATION_MUST_NOT_REQUEST_MODEL')
        },
        assertCurrent() {
          if (canceled) throw new Error('ENGINEERING_CANCEL_OBSERVED')
        }
      })
    ).rejects.toThrow('ENGINEERING_CANCEL_OBSERVED')
  } finally {
    clearImmediate(pending)
  }
})

it.runIf(process.env.JIWEI_SYNTAX_INTEGRATION === '1')(
  'verifies actual CST child aliases with original-byte work bounded by the source rather than source times child count',
  async () => {
    const text = '# Original 😀\r\ndef rule(value):\r\n    marker = "😀中"\r\n' + '    value += 1\r\n'.repeat(160) + '    return value\r\n',
      file = await fileInput('py', text),
      native = await parseCode(file.path, 'py', { nativeArtifact: true }),
      payload = readNativeArtifact(native.nativeArtifact),
      artifact = createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, {
        ...(payload.raw as Record<string, unknown>),
        syntax: actualCst(file.bytes, 'python', file.path)
      }),
      parsed = buildCodeUnits(artifact, file.sourceIRContext),
      from = Buffer.from,
      originalHash = sha(file.bytes)
    let copiedBytes = 0
    // Count actual source bytes copied at the verification boundary. Buffers
    // are real and comparisons still run; no timing threshold or fake parser.
    const copy = vi.spyOn(Buffer, 'from').mockImplementation(((value: unknown, ...args: unknown[]) => {
      if (typeof value === 'string') copiedBytes += Buffer.byteLength(value)
      return Reflect.apply(from, Buffer, [value, ...args])
    }) as typeof Buffer.from)
    let layout: ReturnType<typeof createLogicalContentLayout>
    try {
      layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, file.base.revisionId)
    } finally {
      copy.mockRestore()
    }
    const functionUnit = parsed.semanticUnits.find((unit) => unit.kind === 'code_symbol')!,
      members = layout.groups.get(functionUnit.unitId)!
    expect(members.length).toBeGreaterThan(160)
    expect(members.every((unit) => layout.owners.get(unit.unitId) === functionUnit.unitId)).toBe(true)
    expect(sha(file.bytes)).toBe(originalHash)
    expect(copiedBytes, 'nested source-byte checks must scale with source coverage, not copy the full parent per statement').toBeLessThan(
      file.bytes.length * 16
    )
  }
)

it.runIf(process.env.JIWEI_SYNTAX_INTEGRATION === '1')(
  'keeps byte-bound ownership inside a partial CST parent after multibyte text and CRLF',
  async () => {
    const text =
        '# Original 😀\r\ndef rule(value):\r\n    marker = "😀中"\r\n    first = value\r\n    middle = value\r\n    last = value\r\n    return value\r\n',
      file = await fileInput('py', text),
      native = await parseCode(file.path, 'py', { nativeArtifact: true }),
      payload = readNativeArtifact(native.nativeArtifact),
      artifact = createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, {
        ...(payload.raw as Record<string, unknown>),
        syntax: actualCst(file.bytes, 'python', file.path)
      }),
      parsed = buildCodeUnits(artifact, file.sourceIRContext),
      parent = parsed.semanticUnits.find((unit) => unit.kind === 'code_symbol')!,
      parentSpan = parent.orderedSpans[0],
      parentText = parsed.sourceIR.nodes.find((node) => node.id === parentSpan.unitId)!.text!,
      start = [...parentText.slice(0, parentText.indexOf('middle = value'))].length,
      end = [...parentText.slice(0, parentText.indexOf('last = value') + 'last = value'.length)].length,
      map = createSourceTextMap(parsed.sourceIR),
      child = (value: string) =>
        parsed.semanticUnits.find((unit) =>
          unit.orderedSpans.some((span) => parsed.sourceIR.nodes.find((node) => node.id === span.unitId)?.text?.trim() === value)
        )!
    parent.orderedSpans = [map.slice(parentSpan.unitId, start, end).span]
    const layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, file.base.revisionId)
    expect(layout.owners.get(child('middle = value').unitId)).toBe(parent.unitId)
    expect(layout.owners.get(child('last = value').unitId)).toBe(parent.unitId)
    expect(layout.owners.get(child('first = value').unitId)).not.toBe(parent.unitId)
    expect(layout.owners.get(child('return value').unitId)).not.toBe(parent.unitId)
  }
)

it.runIf(process.env.JIWEI_SYNTAX_INTEGRATION === '1')(
  'rejects a same-size CST child text substitution within a verified multibyte parent range',
  async () => {
    const text = '# Original 😀\r\ndef rule(value):\r\n    marker = "😀中"\r\n    value += 1\r\n    return value\r\n',
      file = await fileInput('py', text),
      native = await parseCode(file.path, 'py', { nativeArtifact: true }),
      payload = readNativeArtifact(native.nativeArtifact),
      artifact = createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, {
        ...(payload.raw as Record<string, unknown>),
        syntax: actualCst(file.bytes, 'python', file.path)
      }),
      parsed = buildCodeUnits(artifact, file.sourceIRContext),
      child = parsed.sourceIR.nodes.find((node) => node.text?.trim() === 'value += 1')!
    expect(child).toBeDefined()
    child.text = child.text!.replace('value', 'other')
    expect(() => createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, file.base.revisionId)).toThrow(
      'PROJECTION_ORIGINAL_RANGE_TEXT_MISMATCH'
    )
  }
)

it.runIf(process.env.JIWEI_SYNTAX_INTEGRATION === '1')(
  'packages a complete large CRLF CST function after logical planning without losing the tail',
  async () => {
    const text = '# CST original 😀\r\ndef rule(value):\r\n' + '    value += 1\r\n'.repeat(2200) + '    return value\r\n',
      file = await fileInput('py', text),
      native = await parseCode(file.path, 'py', { nativeArtifact: true }),
      payload = readNativeArtifact(native.nativeArtifact),
      syntax = actualCst(file.bytes, 'python', file.path),
      artifact = createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, {
        ...(payload.raw as Record<string, unknown>),
        syntax
      }),
      parsed = buildCodeUnits(artifact, file.sourceIRContext),
      logical = await deriveLogicalUnits(
        { ...parsed, recipeId: file.base.recipeId, revisionId: file.base.revisionId, constraints: [] },
        { assertCurrent() {} }
      )
    expect(logical.status).toBe('ready')
    if (logical.status !== 'ready') return
    const impl = await api(),
      plan = await impl.buildRetrievalProjections(
        {
          ...file.base,
          ...parsed,
          semanticUnits: logical.units,
          profile: { ...file.base.profile, maxInputTokens: { state: 'known', value: 20000 } }
        },
        { count, assertCurrent() {} }
      )
    expect(plan.result.status).toBe('complete')
    expect(occurrences(plan, 'return value')).toBe(1)
    expect(occurrences(plan, 'CST original 😀')).toBe(1)
  },
  60_000
)
function noteRequest(doc?: Parameters<typeof jsonToYState>[0]): ProjectionRequest {
  const state = jsonToYState(
      doc ?? {
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { id: 'actual-block' }, content: [{ type: 'text', text: 'ONE_NATIVE_FACT' }] }]
      }
    ),
    revisionId = uuidv7(),
    artifact = createNativeNoteArtifact('native-note', state),
    parsed = buildNativeUnits(artifact, {
      rootRef: { vaultId: 'projection-unit-engineering', entityType: 'note', entityId: 'native-note' },
      snapshotHash: sha(state),
      revisionId,
      parserProfileId: uuidv7()
    })
  return { ...request('profile configuration only'), ...parsed, revisionId }
}
function occurrences(plan: Plan, text: string): number {
  return plan.inputs.reduce((sum, part) => sum + part.input.text.split(text).length - 1, 0)
}

it('indexes attributed human metadata separately from original evidence and counts its complete projection input', async () => {
  const input = noteRequest(),
    unit = input.semanticUnits.find((unit) =>
      unit.orderedSpans.some((span) => input.sourceIR.nodes.find((node) => node.id === span.unitId)?.text === 'ONE_NATIVE_FACT')
    )!,
    constraintRef = uuidv7()
  unit.manualConstraintRefs = [constraintRef]
  unit.auxiliary = [
    { field: 'label', value: 'HUMAN_LABEL_XJ-017', origin: 'human', authorRef: 'engineer', revisionId: input.revisionId, constraintRef }
  ]
  input.profile = { ...input.profile, maxInputTokens: { state: 'known', value: 1024 } }
  const before = JSON.stringify(input.sourceIR),
    impl = await api(),
    plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    lexical = serializeLexicalInput(
      LEXICAL_SERIALIZATION,
      'ONE_NATIVE_FACT',
      JSON.stringify({ serializationVersion: 'semantic-unit-v1', unit }),
      { unitId: unit.unitId, revisionId: unit.revisionId }
    )
  expect(plan.result.status).toBe('complete')
  expect(plan.inputs.some((part) => part.input.text.includes('human label: HUMAN_LABEL_XJ-017'))).toBe(true)
  for (const part of plan.inputs) {
    expect(part.input.tokens).toMatchObject({ state: 'known', value: Buffer.byteLength(part.input.text) + 2 })
    expect(part.input.text).toContain('ONE_NATIVE_FACT')
  }
  expect(lexical.text).toBe('one_native_fact')
  expect(lexical.fields).toContain('human_label_xj-017')
  expect(lexical.identifiers).toContain('human_label_xj-017')
  expect(JSON.stringify(input.sourceIR)).toBe(before)
  const malformed = { ...unit, auxiliary: [{ ...unit.auxiliary[0], revisionId: uuidv7() }] }
  expect(() =>
    serializeLexicalInput(
      LEXICAL_SERIALIZATION,
      'ONE_NATIVE_FACT',
      JSON.stringify({ serializationVersion: 'semantic-unit-v1', unit: malformed }),
      { unitId: unit.unitId, revisionId: unit.revisionId }
    )
  ).toThrow('LEXICAL_FIELD_OWNER_MISMATCH')
})

it('retains explicit logical support-group membership in each physical projection while accepting legacy projections', () => {
  const input = request('Original cue'),
    logical = input.semanticUnits.find((unit) => unit.kind === 'media_segment')!,
    projection = {
      projectionId: uuidv7(),
      semanticUnitId: logical.unitId,
      revisionId: input.revisionId,
      orderedSourceSpans: logical.orderedSpans,
      contextRefs: [],
      profileId: input.profile.id,
      serializationVersion: 'engineering-v1',
      actualInputHash: sha('Original cue'),
      tokenMeasurement: { state: 'unknown', reasonCode: 'COUNT_PENDING' },
      coverageState: 'unknown',
      indexState: 'pending',
      reasonCode: 'BUDGET_PENDING'
    }
  expect(RetrievalProjectionSchema.safeParse(projection).success).toBe(true)
  const grouped = { ...projection, supportGroup: { id: uuidv7(), semanticUnitIds: [logical.unitId] } }
  expect(RetrievalProjectionSchema.safeParse(grouped).success).toBe(true)
  expect(
    RetrievalProjectionSchema.safeParse({ ...grouped, supportGroup: { ...grouped.supportGroup, semanticUnitIds: [uuidv7()] } }).success
  ).toBe(false)
  expect(
    RetrievalProjectionSchema.safeParse({
      ...grouped,
      supportGroup: { ...grouped.supportGroup, semanticUnitIds: [logical.unitId, logical.unitId] }
    }).success
  ).toBe(false)
})

it('covers a complete oversized original cue with bounded final inputs, one logical identity and unchanged native timing', async () => {
  const impl = await api(),
    text = 'FIRST😀。' + '完整原文。'.repeat(30) + 'MIDDLE。' + '后续条件。'.repeat(30) + 'LAST_TAIL',
    input = request(text),
    plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    map = createSourceTextMap(input.sourceIR),
    logical = input.semanticUnits.find((unit) => unit.kind === 'media_segment')!
  expect(plan.result.data).not.toBeNull()
  if (!plan.result.data) return
  const projections = plan.result.data.filter((projection) => projection.semanticUnitId === logical.unitId)
  expect(projections.length).toBeGreaterThan(1)
  const spans = projections.flatMap((projection) => projection.orderedSourceSpans)
  expect(spans.map((span) => map.resolve(span).text).join('')).toBe(text)
  let previous = 0
  for (const span of spans) {
    expect(span.textRange!.start).toBe(previous)
    previous = span.textRange!.end
    expect(span.location).toMatchObject({ kind: 'media', startMs: 1000, endMs: 2000, precision: 'unit' })
  }
  expect(previous).toBe([...text].length)
  const groups = projections.map(
    (p) => (p as RetrievalProjection & { supportGroup: { id: string; semanticUnitIds: string[] } }).supportGroup
  )
  expect(groups.every((group) => group?.id && group.semanticUnitIds.includes(logical.unitId))).toBe(true)
  expect(new Set(groups.map((group) => group.id)).size).toBe(1)
  const actual = new Map(plan.inputs.map((part) => [part.projectionId, part.input]))
  for (const projection of projections) {
    const serialized = actual.get(projection.projectionId)!
    expect(serialized.text).toContain('passage: title: Engineering source\n')
    expect(Buffer.byteLength(serialized.text) + 2).toBeLessThanOrEqual(96)
    expect(projection.actualInputHash).toBe(sha(serialized.text))
    expect(projection.tokenMeasurement).toMatchObject({ state: 'exact', tokens: Buffer.byteLength(serialized.text) + 2 })
    expect(projection.indexState).toBe('pending')
  }
  expect(plan.coverage.uncovered).toEqual([])
})

it('retains source coverage as explicitly vector-uncovered when effective model capacity is unknown', async () => {
  const impl = await api(),
    input = request('A complete original that stays readable.'),
    original = JSON.stringify(input.sourceIR)
  input.profile = { ...input.profile, maxInputTokens: { state: 'unknown', value: null, reasonCode: 'UNMEASURED_ENGINEERING_PROFILE' } }
  const plan = await impl.buildRetrievalProjections(input, {
    count: async () => {
      throw new Error('UNEXPECTED_TOKENIZER_SEND')
    },
    assertCurrent() {}
  })
  expect(plan.result.status).toBe('partial')
  expect(plan.inputs).toEqual([])
  expect(plan.coverage.uncovered).toEqual(
    expect.arrayContaining([
      { unitId: input.semanticUnits.find((unit) => unit.kind === 'media_segment')!.unitId, reasonCode: 'EMBEDDING_CAPACITY_UNKNOWN' }
    ])
  )
  expect(JSON.stringify(input.sourceIR)).toBe(original)
})

it('counts the complete required original context in every physical input without repeating it as primary source coverage', async () => {
  const impl = await api(),
    body = 'FIRST. ' + 'An original condition. '.repeat(30) + 'TAIL',
    input = request(body + '\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nREQUIRED_HEADER'),
    [logical, header] = input.semanticUnits.filter((unit) => unit.kind === 'media_segment')
  // Declared engineering graph dependency; both ends are real original cue nodes.
  logical.relations.push({
    id: uuidv7(),
    from: logical.nativeRefs[0],
    to: header.nativeRefs[0],
    type: 'requires_context',
    basis: 'parser',
    validationState: 'verified',
    version: 1
  })
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    projections = plan.result.data!.filter((projection) => projection.semanticUnitId === logical.unitId),
    inputs = new Map(plan.inputs.map((part) => [part.projectionId, part.input])),
    map = createSourceTextMap(input.sourceIR)
  expect(projections.length).toBeGreaterThan(1)
  expect(
    projections
      .flatMap((projection) => projection.orderedSourceSpans)
      .map((span) => map.resolve(span).text)
      .join('')
  ).toBe(body)
  for (const projection of projections) {
    expect(projection.contextRefs.map((span) => map.resolve(span).text)).toEqual(['REQUIRED_HEADER'])
    const actual = inputs.get(projection.projectionId)!
    expect(actual.text).toContain('context: REQUIRED_HEADER\n')
    expect(Buffer.byteLength(actual.text) + 2).toBeLessThanOrEqual(96)
  }
})

it('does not promote a model-suggested dependency into mandatory context even if it incorrectly claims verified state', async () => {
  const impl = await api(),
    input = request('Original body.\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nUNTRUSTED_MODEL_CONTEXT'),
    [logical, suggestion] = input.semanticUnits.filter((unit) => unit.kind === 'media_segment')
  logical.relations.push({
    id: uuidv7(),
    from: logical.nativeRefs[0],
    to: suggestion.nativeRefs[0],
    type: 'requires_context',
    basis: 'model',
    validationState: 'verified',
    version: 1
  })
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    projections = plan.result.data!.filter((projection) => projection.semanticUnitId === logical.unitId),
    inputs = new Map(plan.inputs.map((part) => [part.projectionId, part.input]))
  expect(projections.length).toBeGreaterThan(0)
  for (const projection of projections) {
    expect(projection.contextRefs).toEqual([])
    expect(inputs.get(projection.projectionId)!.text).not.toContain('UNTRUSTED_MODEL_CONTEXT')
  }
})

it('does not encode a prefix or invent a zero token count when the actual counter cannot measure its complete input', async () => {
  const impl = await api(),
    input = request('A complete original that remains available for lexical reading.'),
    plan = await impl.buildRetrievalProjections(input, {
      count: async () => ({ state: 'unknown', value: null, reasonCode: 'ENGINEERING_COUNTER_UNAVAILABLE' }),
      assertCurrent() {}
    })
  expect(plan.result.status).toBe('partial')
  expect(plan.inputs).toEqual([])
  expect(plan.result.unprocessedSpans.length).toBeGreaterThan(0)
  expect(plan.coverage.uncovered).toContainEqual({
    unitId: input.semanticUnits.find((unit) => unit.kind === 'media_segment')!.unitId,
    reasonCode: 'EMBEDDING_TOKEN_COUNT_UNKNOWN'
  })
})

it('encodes a native paragraph and its inline text once while retaining the represented logical members in its support group', async () => {
  const impl = await api(),
    input = noteRequest(),
    leaf = input.sourceIR.nodes.find((node) => node.text === 'ONE_NATIVE_FACT')!,
    paragraph = input.semanticUnits.find((unit) => unit.kind === 'paragraph' && unit.orderedSpans.some((span) => span.unitId === leaf.id))!
  expect(paragraph).toBeDefined()
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(occurrences(plan, 'ONE_NATIVE_FACT')).toBe(1)
  const primary = plan.result.data!.filter((projection) => projection.semanticUnitId === paragraph.unitId)
  expect(primary.length).toBeGreaterThan(0)
  expect(primary.every((projection) => projection.supportGroup?.semanticUnitIds.includes(leaf.id))).toBe(true)
})

it('preserves adjacent styled native runs, identifiers and original hard breaks in the exact counted model input', async () => {
  const input = noteRequest({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { id: 'styled-original' },
        content: [
          { type: 'text', text: '12' },
          { type: 'text', text: '34', marks: [{ type: 'bold' }] },
          { type: 'hardBreak' },
          { type: 'text', text: 'XJ-' },
          { type: 'text', text: '017😀', marks: [{ type: 'italic' }] }
        ]
      }
    ]
  })
  input.profile = {
    ...input.profile,
    documentInstruction: '',
    titleTemplate: '',
    contextTemplate: '',
    maxInputTokens: { state: 'known', value: 8192 }
  }
  input.title = ''
  const counted: string[] = [],
    plan = await (
      await api()
    ).buildRetrievalProjections(input, {
      count: async (text) => {
        counted.push(text)
        return count(text)
      },
      assertCurrent() {}
    })
  expect(counted).toEqual(['1234\nXJ-017😀'])
  expect(plan.inputs.map((part) => part.input.text)).toEqual(['1234\nXJ-017😀'])
})

it('preserves native inline adjacency while retaining separate table-cell boundaries', async () => {
  const input = noteRequest({
    type: 'doc',
    content: [
      {
        type: 'table',
        attrs: { id: 'inline-table' },
        content: [
          {
            type: 'tableRow',
            attrs: { id: 'inline-row' },
            content: [
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'paragraph',
                    attrs: { id: 'inline-number' },
                    content: [
                      { type: 'text', text: '12' },
                      { type: 'text', text: '34', marks: [{ type: 'bold' }] }
                    ]
                  }
                ]
              },
              { type: 'tableCell', content: [{ type: 'paragraph', attrs: { id: 'inline-unit' }, content: [{ type: 'text', text: 'kg' }] }] }
            ]
          }
        ]
      }
    ]
  })
  input.profile = {
    ...input.profile,
    documentInstruction: '',
    titleTemplate: '',
    contextTemplate: '',
    maxInputTokens: { state: 'known', value: 8192 }
  }
  input.title = ''
  const plan = await (await api()).buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(plan.inputs.map((part) => part.input.text)).toEqual(['1234\nkg'])
})

it('does not concatenate native text across an opaque inline image occurrence', async () => {
  const input = noteRequest({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { id: 'opaque-original' },
        content: [
          { type: 'text', text: '12' },
          { type: 'image', attrs: { src: 'unavailable-engineering-image' } },
          { type: 'text', text: '34', marks: [{ type: 'bold' }] }
        ]
      }
    ]
  })
  input.profile = {
    ...input.profile,
    documentInstruction: '',
    titleTemplate: '',
    contextTemplate: '',
    maxInputTokens: { state: 'known', value: 8192 }
  }
  input.title = ''
  const plan = await (await api()).buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(plan.inputs.map((part) => part.input.text)).toEqual(['12\n34'])
})

it('keeps native styled required cue context intact and distinct from the body', async () => {
  const input = noteRequest({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: 'styled-row' },
        content: [
          {
            type: 'cornellCue',
            content: [
              {
                type: 'paragraph',
                attrs: { id: 'styled-cue' },
                content: [
                  { type: 'text', text: 'Limit 12' },
                  { type: 'text', text: '34', marks: [{ type: 'bold' }] },
                  { type: 'hardBreak' },
                  { type: 'text', text: 'kg' }
                ]
              }
            ]
          },
          {
            type: 'cornellBody',
            content: [{ type: 'paragraph', attrs: { id: 'styled-body' }, content: [{ type: 'text', text: 'Original conditions' }] }]
          }
        ]
      }
    ]
  })
  input.profile = {
    ...input.profile,
    documentInstruction: '',
    titleTemplate: '',
    contextTemplate: '',
    maxInputTokens: { state: 'known', value: 8192 }
  }
  input.title = ''
  const plan = await (await api()).buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(plan.inputs.map((part) => part.input.text)).toEqual(['context:\nLimit 1234\nkg\n\ncontent:\nLimit 1234\nkg\nOriginal conditions'])
})

it('blocks conflicting enabled aliases of the same native evidence before sending any model input', async () => {
  const impl = await api(),
    input = noteRequest(),
    leaf = input.sourceIR.nodes.find((node) => node.text === 'ONE_NATIVE_FACT')!,
    inline = input.semanticUnits.find((unit) => unit.unitId === leaf.id)!
  expect(inline).toBeDefined()
  inline.enabled = false
  await expect(
    impl.buildRetrievalProjections(input, {
      count: async () => {
        throw new Error('UNEXPECTED_TOKENIZER_SEND')
      },
      assertCurrent() {}
    })
  ).rejects.toThrow('PROJECTION_UNIT_ENABLE_CONFLICT')
})

it('retains multiple supplied native anchors for one canonical fact without encoding that fact twice', async () => {
  const impl = await api(),
    input = noteRequest(),
    leaf = input.sourceIR.nodes.find((node) => node.text === 'ONE_NATIVE_FACT')!,
    original = leaf.nativeRefs[0],
    alternate = {
      ...structuredClone(original),
      location: {
        ...original.location,
        kind: 'native' as const,
        recordId: 'engineering-alternative',
        precision: 'unit' as const,
        validationStatus: 'unverified' as const
      }
    }
  // Alternative position is supplied engineering metadata for this consumer
  // test; it does not assert that the native-note parser acquired this locator.
  leaf.nativeRefs.push(alternate)
  input.sourceIR.issues.push({ code: 'ENGINEERING_ALTERNATIVE_ANCHOR_UNVERIFIED', spans: [alternate], severity: 'warning' })
  for (const unit of input.semanticUnits) {
    unit.nativeRefs = unit.nativeRefs.flatMap((span) => (span.unitId === leaf.id ? [span, alternate] : [span]))
    unit.orderedSpans = unit.orderedSpans.flatMap((span) => (span.unitId === leaf.id ? [span, alternate] : [span]))
  }
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(occurrences(plan, 'ONE_NATIVE_FACT')).toBe(1)
  const primary = plan.result.data!.filter((projection) => projection.orderedSourceSpans.some((span) => span.unitId === leaf.id))
  expect(primary).toHaveLength(1)
  expect(primary[0].orderedSourceSpans).toHaveLength(2)
  expect(primary[0].orderedSourceSpans.map((span) => span.location)).toEqual([original.location, alternate.location])
})

it('keeps explicit navigation parents from reabsorbing a resolved content boundary', async () => {
  const impl = await api(),
    input = noteRequest(),
    leaf = input.sourceIR.nodes.find((node) => node.text === 'ONE_NATIVE_FACT')!,
    paragraph = input.semanticUnits.find((unit) => unit.kind === 'paragraph')!,
    inline = input.semanticUnits.find((unit) => unit.unitId === leaf.id)!
  Object.assign(paragraph, { projectionRole: 'navigation' })
  Object.assign(inline, { projectionRole: 'content' })
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(occurrences(plan, 'ONE_NATIVE_FACT')).toBe(1)
  expect(plan.result.data!.map((projection) => projection.semanticUnitId)).toEqual([inline.unitId])
})

it('reports all represented aliases as vector-uncovered when their shared physical encoding cannot be measured', async () => {
  const impl = await api(),
    input = noteRequest(),
    leaf = input.sourceIR.nodes.find((node) => node.text === 'ONE_NATIVE_FACT')!,
    paragraph = input.semanticUnits.find((unit) => unit.kind === 'paragraph')!
  input.profile = { ...input.profile, maxInputTokens: { state: 'unknown', value: null, reasonCode: 'UNMEASURED_PROFILE' } }
  const plan = await impl.buildRetrievalProjections(input, {
    count: async () => {
      throw new Error('UNEXPECTED_TOKENIZER_SEND')
    },
    assertCurrent() {}
  })
  expect(plan.coverage.uncovered).toEqual(
    expect.arrayContaining([
      { unitId: paragraph.unitId, reasonCode: 'EMBEDDING_CAPACITY_UNKNOWN' },
      { unitId: leaf.id, reasonCode: 'EMBEDDING_CAPACITY_UNKNOWN' }
    ])
  )
  expect(
    plan.coverage.uncovered.every(
      (item) => !plan.coverage.excluded?.some((excluded: { unitId: string }) => excluded.unitId === item.unitId)
    )
  ).toBe(true)
  expect(plan.inputs).toEqual([])
})

it('retains an unprocessed primary span when its mandatory source context has no available textual representation', async () => {
  const impl = await api(),
    input = request('Original cue requiring unavailable audio evidence.'),
    logical = input.semanticUnits.find((unit) => unit.kind === 'media_segment')!,
    unavailable = input.sourceIR.issues.find((issue) => issue.code === 'AUDIO_UNAVAILABLE')!.spans[0]
  expect(input.sourceIR.nodes.find((node) => node.id === unavailable.unitId)!.text).toBeNull()
  logical.relations.push({
    id: uuidv7(),
    from: logical.nativeRefs[0],
    to: unavailable,
    type: 'requires_context',
    basis: 'parser',
    validationState: 'verified',
    version: 1
  })
  const plan = await impl.buildRetrievalProjections(input, {
    count: async () => {
      throw new Error('UNEXPECTED_TOKENIZER_SEND')
    },
    assertCurrent() {}
  })
  expect(plan.result.status).toBe('partial')
  expect(plan.coverage.uncovered).toContainEqual({ unitId: logical.unitId, reasonCode: 'REQUIRED_CONTEXT_UNAVAILABLE' })
  expect(plan.result.unprocessedSpans.some((span) => span.unitId === logical.nativeRefs[0].unitId)).toBe(true)
  expect(plan.inputs).toEqual([])
})

it('keeps a required context subrange exact rather than expanding it to an unrelated whole target unit', async () => {
  const impl = await api(),
    input = request('Body.\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nHEADER. UNRELATED'),
    [logical, header] = input.semanticUnits.filter((unit) => unit.kind === 'media_segment'),
    map = createSourceTextMap(input.sourceIR),
    range = map.slice(header.orderedSpans[0].unitId, 0, 7).span
  logical.relations.push({
    id: uuidv7(),
    from: logical.nativeRefs[0],
    to: range,
    type: 'requires_context',
    basis: 'human',
    validationState: 'confirmed',
    version: 1
  })
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    parts = plan.result.data!.filter((part) => part.semanticUnitId === logical.unitId)
  expect(parts.length).toBeGreaterThan(0)
  for (const part of parts) expect(part.contextRefs.map((span) => map.resolve(span).text)).toEqual(['HEADER.'])
})

it('blocks cyclic required context before any tokenizer send', async () => {
  const impl = await api(),
    input = request('Body.\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nHeader.'),
    [first, second] = input.semanticUnits.filter((unit) => unit.kind === 'media_segment')
  for (const [from, to] of [
    [first, second],
    [second, first]
  ])
    from.relations.push({
      id: uuidv7(),
      from: from.nativeRefs[0],
      to: to.nativeRefs[0],
      type: 'requires_context',
      basis: 'parser',
      validationState: 'verified',
      version: 1
    })
  await expect(
    impl.buildRetrievalProjections(input, {
      count: async () => {
        throw new Error('UNEXPECTED_TOKENIZER_SEND')
      },
      assertCurrent() {}
    })
  ).rejects.toThrow('PROJECTION_REQUIRED_CONTEXT_CYCLE')
})

it('retains different required ranges of the same target and serializes overlapping context only once', async () => {
  const impl = await api(),
    input = request('Body.\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nHEAD_A. HEAD_B. TAIL_C.'),
    [logical, header] = input.semanticUnits.filter((unit) => unit.kind === 'media_segment'),
    map = createSourceTextMap(input.sourceIR)
  for (const [start, end] of [
    [0, 7],
    [5, 15],
    [15, 23]
  ])
    logical.relations.push({
      id: uuidv7(),
      from: logical.nativeRefs[0],
      to: map.slice(header.nativeRefs[0].unitId, start, end).span,
      type: 'requires_context',
      basis: 'human',
      validationState: 'confirmed',
      version: 1
    })
  const plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    parts = plan.result.data!.filter((part) => part.semanticUnitId === logical.unitId),
    inputs = new Map(plan.inputs.map((part) => [part.projectionId, part.input]))
  expect(parts.length).toBeGreaterThan(0)
  for (const part of parts) {
    expect(part.contextRefs.map((span) => map.resolve(span).text).join('')).toBe('HEAD_A. HEAD_B. TAIL_C.')
    expect(inputs.get(part.projectionId)!.text.split('HEAD_A.').length - 1).toBe(1)
    expect(inputs.get(part.projectionId)!.text).toContain('TAIL_C.')
  }
})

it('discards every prepared fragment of a logical unit when a later exact count becomes unavailable', async () => {
  const impl = await api(),
    input = request('FIRST。' + '完整事实。'.repeat(50) + 'TAIL')
  let calls = 0
  const plan = await impl.buildRetrievalProjections(input, {
    count: async (text) => (++calls < 6 ? count(text) : { state: 'unknown', value: null, reasonCode: 'COUNTER_UNAVAILABLE' }),
    assertCurrent() {}
  })
  expect(calls).toBeGreaterThanOrEqual(6)
  expect(plan.inputs).toEqual([])
  expect(plan.result.data).toEqual([])
  expect(plan.coverage.uncovered.some((part) => part.reasonCode === 'EMBEDDING_TOKEN_COUNT_UNKNOWN')).toBe(true)
})

it('rechecks the session immediately after a tokenizer await and rejects a stale model lease', async () => {
  const impl = await api(),
    input = request('Original available content.')
  let current = true
  await expect(
    impl.buildRetrievalProjections(input, {
      count: async (text) => {
        const measured = await count(text)
        current = false
        return measured
      },
      assertCurrent() {
        if (!current) throw new Error('EMBEDDING_SESSION_CHANGED')
      }
    })
  ).rejects.toThrow('EMBEDDING_SESSION_CHANGED')
})

it('uses the actual multiline log records without also indexing their navigation source text', async () => {
  const impl = await api(),
    file = await fileInput('log', '2026-10-29T10:00:00Z ERROR FIRST_EVENT\r\n  stack😀\r\n2026-10-29T10:01:00Z INFO LAST_EVENT\r\n'),
    parsed = await parseCode(file.path, 'log', { nativeArtifact: true, codeStructure: true, sourceIRContext: file.sourceIRContext }),
    plan = await impl.buildRetrievalProjections(
      { ...file.base, sourceIR: parsed.sourceIR!, semanticUnits: parsed.semanticUnits! },
      { count, assertCurrent() {} }
    )
  expect(occurrences(plan, 'FIRST_EVENT')).toBe(1)
  expect(occurrences(plan, 'LAST_EVENT')).toBe(1)
})

it('conserves every field of a real oversized CSV record across model projections', async () => {
  const impl = await api(),
    values = Array.from({ length: 73 }, (_, index) => `fact_${index}_😀`),
    file = await fileInput('csv', values.join(',')),
    parsed = await parseCsv(file.path, 'source.csv', { nativeArtifact: true, tableStructure: true, sourceIRContext: file.sourceIRContext }),
    input = { ...file.base, sourceIR: parsed.sourceIR!, semanticUnits: parsed.semanticUnits! },
    record = input.semanticUnits.find((unit) => unit.kind === 'record')!,
    plan = await impl.buildRetrievalProjections(input, { count, assertCurrent() {} }),
    parts = plan.result.data!.filter((projection) => projection.semanticUnitId === record.unitId),
    map = createSourceTextMap(input.sourceIR)
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.flatMap((part) => part.orderedSourceSpans).map((span) => map.resolve(span).text)).toEqual(values)
  for (const value of values) expect(occurrences(plan, value)).toBe(1)
  expect(plan.coverage.uncovered).toEqual([])
})

it('keeps a complete long original native paragraph as one logical unit with all physical ranges', async () => {
  const impl = await api(),
    body = 'CORNELL_FIRST。' + '原始条件😀\r\n'.repeat(80) + 'CORNELL_MIDDLE。' + '完整例外。'.repeat(80) + 'CORNELL_TAIL',
    state = jsonToYState({
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: 'long-cornell' }, content: [{ type: 'text', text: body }] }]
    }),
    base = request('profile configuration only'),
    parsed = buildNativeUnits(createNativeNoteArtifact('cornell-note', state), {
      rootRef: { ...base.sourceIR.rootRef, entityType: 'note', entityId: 'cornell-note' },
      snapshotHash: sha(state),
      revisionId: base.revisionId,
      parserProfileId: base.sourceIR.parserProfileId
    }),
    logical = parsed.semanticUnits.find((unit) => unit.kind === 'paragraph')!,
    plan = await impl.buildRetrievalProjections({ ...base, ...parsed }, { count, assertCurrent() {} }),
    parts = plan.result.data!.filter((part) => part.semanticUnitId === logical.unitId),
    map = createSourceTextMap(parsed.sourceIR)
  expect(parts.length).toBeGreaterThan(1)
  expect(
    parts
      .flatMap((part) => part.orderedSourceSpans)
      .map((span) => map.resolve(span).text)
      .join('')
  ).toBe(body)
  expect(occurrences(plan, 'CORNELL_TAIL')).toBe(1)
  expect(parts.every((part) => part.orderedSourceSpans.every((span) => span.location.precision === 'unit'))).toBe(true)
})

it('retains a real Cornell row identity and repeats its original cue in every bounded physical projection', async () => {
  const impl = await api(),
    cue = '适用条件',
    body = 'CORNELL_FIRST。' + '完整事实😀\r\n'.repeat(80) + 'CORNELL_MIDDLE。' + '完整例外。'.repeat(80) + 'CORNELL_TAIL',
    state = jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'cornellRow',
          attrs: { id: 'actual-cornell-row' },
          content: [
            {
              type: 'cornellCue',
              content: [{ type: 'paragraph', attrs: { id: 'actual-cornell-cue' }, content: [{ type: 'text', text: cue }] }]
            },
            {
              type: 'cornellBody',
              content: [{ type: 'paragraph', attrs: { id: 'actual-cornell-body' }, content: [{ type: 'text', text: body }] }]
            }
          ]
        }
      ]
    }),
    base = request('profile configuration only'),
    parsed = buildNativeUnits(createNativeNoteArtifact('cornell-note', state), {
      rootRef: { ...base.sourceIR.rootRef, entityType: 'note', entityId: 'cornell-note' },
      snapshotHash: sha(state),
      revisionId: base.revisionId,
      parserProfileId: base.sourceIR.parserProfileId
    }),
    rowNode = parsed.sourceIR.nodes.find(
      (node) => node.nativeRefs[0].location.kind === 'native' && node.nativeRefs[0].location.blockId === 'actual-cornell-row'
    )!,
    logical = parsed.semanticUnits.find((unit) => unit.unitId === rowNode.id)!,
    plan = await impl.buildRetrievalProjections({ ...base, ...parsed }, { count, assertCurrent() {} }),
    parts = plan.result.data!.filter((part) => part.semanticUnitId === logical.unitId),
    map = createSourceTextMap(parsed.sourceIR)
  expect(logical.kind).toBe('record')
  expect(parts.length).toBeGreaterThan(1)
  expect(
    parts
      .flatMap((part) => part.orderedSourceSpans)
      .map((span) => map.resolve(span).text)
      .join('')
  ).toBe(cue + body)
  for (const part of parts) {
    expect(part.contextRefs.map((span) => map.resolve(span).text).join('')).toBe(cue)
    expect(plan.inputs.find((input) => input.projectionId === part.projectionId)!.input.text).toContain(cue)
  }
  expect(plan.coverage.uncovered).toEqual([])
})

it('keeps an empty original Cornell cue empty and encodes its complete body without inventing mandatory context', async () => {
  const impl = await api(),
    state = jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'cornellRow',
          attrs: { id: 'empty-cue-row' },
          content: [
            { type: 'cornellCue', content: [{ type: 'paragraph', attrs: { id: 'empty-cue' } }] },
            {
              type: 'cornellBody',
              content: [{ type: 'paragraph', attrs: { id: 'actual-body' }, content: [{ type: 'text', text: 'COMPLETE_BODY' }] }]
            }
          ]
        }
      ]
    }),
    base = request('profile configuration only'),
    parsed = buildNativeUnits(createNativeNoteArtifact('cornell-note', state), {
      rootRef: { ...base.sourceIR.rootRef, entityType: 'note', entityId: 'cornell-note' },
      snapshotHash: sha(state),
      revisionId: base.revisionId,
      parserProfileId: base.sourceIR.parserProfileId
    }),
    plan = await impl.buildRetrievalProjections({ ...base, ...parsed }, { count, assertCurrent() {} })
  expect(plan.result.data).toHaveLength(1)
  expect(plan.result.data![0].contextRefs).toEqual([])
  expect(occurrences(plan, 'COMPLETE_BODY')).toBe(1)
  expect(plan.coverage.uncovered).toEqual([])
  expect(sha(state)).toBe(parsed.sourceIR.snapshotHash)
})

it.skipIf(process.env.JIWEI_SYNTAX_INTEGRATION !== '1')(
  'packages an actual CST long function once and divides at verified statement boundaries',
  async () => {
    const impl = await api(),
      text =
        '\ufeff# source 😀\r\ndef long_function():\r\n' +
        Array.from({ length: 31 }, (_, index) => `    fact_${index} = "value_${index}"\r\n`).join('') +
        '    return "LAST_FUNCTION_FACT"\r\n',
      file = await fileInput('py', text),
      native = await parseCode(file.path, 'py', { nativeArtifact: true }),
      payload = readNativeArtifact(native.nativeArtifact),
      syntax = actualCst(file.bytes, 'python', file.path),
      artifact = createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, {
        ...(payload.raw as Record<string, unknown>),
        syntax
      }),
      parsed = buildCodeUnits(artifact, file.sourceIRContext),
      logical = parsed.semanticUnits.find((unit) => unit.kind === 'code_symbol')!,
      plan = await impl.buildRetrievalProjections(
        { ...file.base, ...parsed, profile: { ...file.base.profile, maxInputTokens: { state: 'known', value: 220 } } },
        { count, assertCurrent() {} }
      ),
      parts = plan.result.data!.filter((part) => part.semanticUnitId === logical.unitId),
      map = createSourceTextMap(parsed.sourceIR),
      body = parts
        .flatMap((part) => part.orderedSourceSpans)
        .map((span) => map.resolve(span).text)
        .join('')
    expect(parts.length).toBeGreaterThan(1)
    expect(body).toBe(parsed.sourceIR.nodes.find((node) => node.id === logical.unitId)!.text)
    // Context is allowed to repeat a signature. Original function facts must not
    // also be encoded as whole-root, block and statement copies.
    expect(occurrences(plan, 'LAST_FUNCTION_FACT')).toBe(1)
    for (const part of parts.slice(0, -1)) expect(map.resolve(part.orderedSourceSpans.at(-1)!).text.endsWith('\n')).toBe(true)
  }
)
