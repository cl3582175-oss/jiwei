import { expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { parseCsv } from '../../src/main/services/parsers/csv'
import { parseCode } from '../../src/main/services/parsers/code'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { createSourceTextMap } from '../../src/main/lib/sourceSpans'
import { freezeSemanticCorpus, semanticReport, type SemanticCorpusInput } from './ragSemanticCorpus'
import type { RetrievalProjection } from '../../src/shared/ragCore'
import { createMediaArtifact, buildMediaUnits } from '../../src/main/services/parsers/mediaUnits'

it('matches only predeclared speech numeral/case equivalents and retains contradictory quantities, words and negation as failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-speech-policy-')),
    bytes = Buffer.from('Controlled media identity for adapter tests; no ASR model or quality evidence.'),
    path = join(directory, 'observation.wav'),
    originalHash = createHash('sha256').update(bytes).digest('hex'),
    { analyseSemanticSnapshot } = await import('./ragSemanticAnalysis')
  await writeFile(path, bytes)
  try {
    for (const [expected, actual, approval, preserved] of [
      ['thirteen', '13', 'approval is not waived by calibration', true],
      ['13', 'THIRTEEN', 'APPROVAL IS NOT WAIVED BY CALIBRATION', true],
      ['twenty-nine', '29', 'Approval is not waived by calibration', true],
      ['one hundred and five', '105', 'Approval is not waived by calibration', true],
      ['zero', '0', 'Approval is not waived by calibration', true],
      ['minus thirteen', '-13', 'Approval is not waived by calibration', true],
      ['thirteen', '130', 'Approval is not waived by calibration', false],
      ['thirteen', '30', 'Approval is not waived by calibration', false],
      ['thirteen', '-13', 'Approval is not waived by calibration', false],
      ['thirteen', 'minus 13', 'Approval is not waived by calibration', false],
      ['thirteen', '013', 'Approval is not waived by calibration', false],
      ['thirteen', '13.0', 'Approval is not waived by calibration', false],
      ['thirteen', '13,000', 'Approval is not waived by calibration', false],
      ['thirteen', 'ID13', 'Approval is not waived by calibration', false],
      ['thirteen', 'thirty thirteen', 'Approval is not waived by calibration', false],
      ['one', 'one thousand', 'Approval is not waived by calibration', false],
      ['one', '1 thousand', 'Approval is not waived by calibration', false],
      ['thirteen', '13', 'approval is waived by calibration', false],
      ['thirteen', '13', 'disapproval is not waived by calibration', false],
      ['thirteen', '13', 'approval is not weightived by calibration', false]
    ] as const) {
      const input: SemanticCorpusInput = {
          version: 'controlled-speech-policy-v1',
          sources: [{ key: 'speech', path, format: 'wav', originalHash, origin: 'authored_fixture', privacy: 'local_only' }],
          cases: [
            {
              id: 'speech-facts',
              sourceKey: 'speech',
              scenario: 'controlled-ASR-observation',
              expectedCapability: 'partial',
              gold: {
                state: 'draft',
                author: 'independent-test-contract',
                basis: 'Controlled adapter terms fixed before the observed input.',
                question: 'What is the retention and approval condition?',
                expectedAnswer: expected + ' days; approval is not waived',
                facts: [
                  {
                    id: 'retention',
                    quote: expected,
                    required: [expected, 'days'],
                    textMatching: 'en-speech-cardinal-case-v1',
                    location: { kind: 'media' }
                  },
                  {
                    id: 'approval',
                    quote: 'Approval is not waived by calibration',
                    required: ['Approval is not waived by calibration'],
                    textMatching: 'en-speech-cardinal-case-v1',
                    location: { kind: 'media' }
                  }
                ]
              }
            }
          ]
        },
        corpus = await freezeSemanticCorpus(input),
        revisionId = uuidv7(),
        parsed = buildMediaUnits(
          createMediaArtifact(bytes, {
            origin: 'asr',
            engine: { name: 'controlled-unit-observation', version: '1' },
            capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
            cues: [
              {
                key: 'segment',
                text: `The retention is ${actual} days. ${approval}.`,
                startMs: 1000,
                endMs: 5000,
                timePrecision: 'segment'
              }
            ]
          }),
          {
            rootRef: { vaultId: 'speech-unit', entityType: 'source', entityId: 'source' },
            snapshotHash: originalHash,
            revisionId,
            parserProfileId: uuidv7()
          }
        ),
        layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
        snapshot = {
          revisionId,
          sourceIR: parsed.sourceIR,
          units: parsed.semanticUnits,
          unitTexts: parsed.semanticUnits.map((unit) => ({ unitId: unit.unitId, text: layout.content(layout.bodies.get(unit.unitId)!) })),
          texts: parsed.sourceIR.nodes.filter((node) => node.text).map((node) => ({ span: node.nativeRefs[0], text: node.text! })),
          projections: [],
          physical: null,
          wire: { tokens: [], embeddings: [] }
        },
        rows = analyseSemanticSnapshot(corpus, 'speech-facts', snapshot)
      expect(rows.find((row) => row.dimension === 'structure')?.status, JSON.stringify({ expected, actual, approval })).toBe(
        preserved ? 'passed' : 'failed'
      )
      expect(rows.find((row) => row.dimension === 'location')?.status).toBe(preserved ? 'passed' : 'failed')
      expect(rows.find((row) => row.dimension === 'coverage')?.status).toBe(preserved ? 'blocked' : 'failed')
      if (expected === 'thirteen' && actual === '13' && preserved) {
        const literal = structuredClone(input)
        literal.cases[0].gold.facts.forEach((fact) => delete fact.textMatching)
        expect(
          analyseSemanticSnapshot(await freezeSemanticCorpus(literal), 'speech-facts', snapshot).find(
            (row) => row.dimension === 'structure'
          )?.status
        ).toBe('failed')
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('waits for the ordinary ingest consumer after a segment/transcript finishes and never turns a queued retry into a final absence', async () => {
  const { semanticSourceExecutionState } = await import('./ragSemanticAnalysis')
  expect(semanticSourceExecutionState).toBeTypeOf('function')
  const preview = { kind: 'source.segment', status: 'done', error: null, createdAt: 1 },
    stale = { kind: 'ingest.project', status: 'failed', error: 'STALE_INPUT', createdAt: 2 },
    consumer = { kind: 'ingest.project', status: 'queued', error: null, createdAt: 3 }
  expect(semanticSourceExecutionState([preview], false)).toBe('waiting')
  expect(semanticSourceExecutionState([stale, preview], false)).toBe('waiting')
  expect(semanticSourceExecutionState([consumer, stale, preview], false)).toBe('waiting')
  expect(semanticSourceExecutionState([{ ...consumer, status: 'done' }, stale, preview], true)).toBe('ready')
  expect(semanticSourceExecutionState([{ ...consumer, status: 'paused' }], true)).toBe('waiting')
  expect(semanticSourceExecutionState([{ ...consumer, status: 'failed', error: 'SOURCE_UNAUTHORIZED' }], false)).toBe('terminal')
  expect(semanticSourceExecutionState([{ ...consumer, status: 'failed', error: 'ENGINE_UNAVAILABLE' }], false)).toBe('terminal')
  expect(semanticSourceExecutionState([{ ...consumer, status: 'done' }], false)).toBe('terminal')
})

it('keeps an unparseable real judgement unscored and distinguishes model failure from an actual low score', async () => {
  const { semanticAnswerStatus } = await import('./ragSemanticAnalysis')
  expect(semanticAnswerStatus('done', 'done', null)).toEqual({ status: 'unscored', reasonCode: 'JUDGEMENT_UNSCORED' })
  expect(semanticAnswerStatus('error', 'done', null)).toEqual({ status: 'failed', reasonCode: 'ACTUAL_ANSWER_FAILED' })
  expect(semanticAnswerStatus('done', 'error', { correct: 2, complete: 2 })).toEqual({
    status: 'failed',
    reasonCode: 'ACTUAL_JUDGE_FAILED'
  })
  expect(semanticAnswerStatus('done', 'done', { correct: 2, complete: 1 })).toEqual({ status: 'failed', reasonCode: 'REAL_JUDGE_RESULT' })
  expect(semanticAnswerStatus('done', 'done', { correct: 2, complete: 2 })).toEqual({ status: 'passed', reasonCode: 'REAL_JUDGE_RESULT' })
})

it('checks complete facts in one actual logical record instead of accepting values from another row', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-analysis-'))
  try {
    const path = join(directory, 'original.csv'),
      bytes = Buffer.from('ID,Limit\nSEM-017,001\nOTHER,999\n'),
      originalHash = createHash('sha256').update(bytes).digest('hex'),
      revisionId = uuidv7()
    await writeFile(path, bytes)
    const parsed = await parseCsv(path, undefined, {
        nativeArtifact: true,
        tableStructure: true,
        sourceIRContext: {
          rootRef: { vaultId: 'semantic-test', entityType: 'source', entityId: 'source' },
          snapshotHash: originalHash,
          parserProfileId: uuidv7(),
          revisionId
        }
      }),
      layout = createLogicalContentLayout(parsed.sourceIR!, parsed.semanticUnits!, revisionId),
      snapshot = {
        revisionId,
        sourceIR: parsed.sourceIR!,
        units: parsed.semanticUnits!,
        unitTexts: parsed.semanticUnits!.map((unit) => ({ unitId: unit.unitId, text: layout.content(layout.bodies.get(unit.unitId)!) })),
        texts: parsed.sourceIR!.nodes.filter((node) => !!node.text).map((node) => ({ span: node.nativeRefs[0], text: node.text! })),
        projections: [],
        physical: null,
        wire: { tokens: [], embeddings: [] }
      },
      input: SemanticCorpusInput = {
        version: 'cross-row-v1',
        sources: [{ key: 'csv', path, format: 'csv', originalHash, origin: 'authored_fixture', privacy: 'cloud_authorized' }],
        cases: [
          {
            id: 'exact-row',
            sourceKey: 'csv',
            scenario: 'row-values',
            expectedCapability: 'supported',
            gold: {
              state: 'draft',
              author: 'test',
              basis: 'Original CSV rows',
              question: 'What is SEM-017?',
              expectedAnswer: '001',
              facts: [{ id: 'limit', quote: 'SEM-017', required: ['SEM-017', '001'], location: { kind: 'sheet', region: 'A2:B2' } }]
            }
          }
        ]
      },
      { analyseSemanticSnapshot } = await import('./ragSemanticAnalysis'),
      corpus = await freezeSemanticCorpus(input),
      rows = analyseSemanticSnapshot(corpus, 'exact-row', snapshot)
    expect(
      rows.find((row) => row.dimension === 'structure')?.status,
      JSON.stringify({ capability: snapshot.sourceIR.capabilities.parse, rows, bodies: snapshot.unitTexts })
    ).toBe('passed')
    expect(rows.find((row) => row.dimension === 'location')?.status).toBe('passed')
    expect(rows.find((row) => row.dimension === 'encoding')).toMatchObject({
      status: 'blocked',
      reasonCode: 'NO_SELECTED_VECTOR_MEMBERSHIP'
    })
    const record = parsed.semanticUnits!.find(
        (unit) =>
          layout.owners.get(unit.unitId) === unit.unitId &&
          snapshot.unitTexts.find((body) => body.unitId === unit.unitId)?.text?.includes('SEM-017')
      )!,
      profileId = uuidv7(),
      projectionId = uuidv7(),
      prefix = 'SEM-017',
      prefixHash = createHash('sha256').update(prefix).digest('hex'),
      projection: RetrievalProjection = {
        projectionId,
        semanticUnitId: record.unitId,
        revisionId,
        orderedSourceSpans: record.orderedSpans,
        contextRefs: [],
        profileId,
        serializationVersion: 'controlled-input-witness',
        actualInputHash: prefixHash,
        tokenMeasurement: { state: 'exact', tokens: 3, tokenizerId: 'controlled-counter', version: '1' },
        coverageState: 'complete',
        indexState: 'indexed'
      },
      controlled = {
        ...snapshot,
        projections: [projection],
        physical: {
          manifestId: uuidv7(),
          revisionId,
          profileId,
          compatibilityEpoch: uuidv7(),
          dimension: 2,
          maxInputTokens: 1024,
          readyProjectionIds: [projectionId],
          vectorErrors: []
        },
        wire: {
          tokens: [{ hash: prefixHash, count: 3 }],
          embeddings: [{ hash: prefixHash, text: prefix, status: 200, dimensions: [2] }]
        }
      },
      truncated = analyseSemanticSnapshot(corpus, 'exact-row', controlled)
    // Valid hashes/counts and a claimed full source span cannot make a prefix
    // that omits the original limit into a complete model input.
    expect(truncated.find((row) => row.dimension === 'encoding')).toMatchObject({
      status: 'failed',
      reasonCode: 'ACTUAL_INPUT_RANGE_MISMATCH'
    })
    const complete = 'ID Limit SEM-017 001 OTHER 999',
      completeHash = createHash('sha256').update(complete).digest('hex')
    controlled.projections = [{ ...projection, actualInputHash: completeHash }]
    controlled.wire = {
      tokens: [{ hash: completeHash, count: 3 }],
      embeddings: [{ hash: completeHash, text: complete, status: 200, dimensions: [2] }]
    }
    expect(
      analyseSemanticSnapshot(corpus, 'exact-row', controlled).find((row) => row.dimension === 'encoding')?.status,
      JSON.stringify(record.orderedSpans.map((span) => createSourceTextMap(parsed.sourceIR!).resolve(span).text))
    ).toBe('passed')
    const sourceMap = createSourceTextMap(parsed.sourceIR!),
      identifier = snapshot.texts.find((part) => part.text === 'SEM-017')!,
      position = record.orderedSpans.findIndex((part) => part.unitId === identifier.span.unitId),
      fragments = ['ID Limit SEM', '-017 001 OTHER 999'],
      hashes = fragments.map((text) => createHash('sha256').update(text).digest('hex')),
      secondProjectionId = uuidv7()
    controlled.projections = [
      {
        ...projection,
        actualInputHash: hashes[0],
        orderedSourceSpans: [...record.orderedSpans.slice(0, position), sourceMap.slice(identifier.span.unitId, 0, 3).span]
      },
      {
        ...projection,
        projectionId: secondProjectionId,
        actualInputHash: hashes[1],
        orderedSourceSpans: [sourceMap.slice(identifier.span.unitId, 3, 7).span, ...record.orderedSpans.slice(position + 1)]
      }
    ]
    controlled.physical.readyProjectionIds = [projectionId, secondProjectionId]
    controlled.wire = {
      tokens: hashes.map((hash) => ({ hash, count: 3 })),
      embeddings: fragments.map((text, index) => ({ hash: hashes[index], text, status: 200, dimensions: [2] }))
    }
    expect(analyseSemanticSnapshot(corpus, 'exact-row', controlled).find((row) => row.dimension === 'encoding')?.status).toBe('passed')
    const annotationsPath = join(directory, 'annotations.json'),
      annotationOriginal = '[{"body":"Requires owner approval"}]',
      annotationHash = createHash('sha256').update(annotationOriginal).digest('hex')
    await writeFile(annotationsPath, annotationOriginal)
    input.sources[0].dependencies = [
      { key: 'annotations', kind: 'annotations', path: annotationsPath, originalHash: annotationHash, privacy: 'cloud_authorized' }
    ]
    const withDependencies = await freezeSemanticCorpus(input),
      attested = analyseSemanticSnapshot(withDependencies, 'exact-row', {
        ...snapshot,
        dependencyHashes: [{ key: 'annotations', originalHash: annotationHash }]
      })
    expect(semanticReport(withDependencies, attested).cells.find((row) => row.dimension === 'structure')?.status).toBe('passed')
    input.cases[0].gold.facts[0].required = ['SEM-017', '999']
    const contradictory = analyseSemanticSnapshot(await freezeSemanticCorpus(input), 'exact-row', snapshot)
    expect(contradictory.find((row) => row.dimension === 'structure')).toMatchObject({
      status: 'failed',
      reasonCode: 'ORIGINAL_FACT_NOT_PRESERVED'
    })
    expect(contradictory.find((row) => row.dimension === 'coverage')?.status).toBe('failed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not borrow a duplicate identifier location from a record with different original conditions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-duplicate-location-'))
  try {
    const path = join(directory, 'original.csv'),
      bytes = Buffer.from('ID,Limit\nSEM-017,001\nSEM-017,999\n'),
      originalHash = createHash('sha256').update(bytes).digest('hex'),
      revisionId = uuidv7(),
      { analyseSemanticSnapshot } = await import('./ragSemanticAnalysis')
    await writeFile(path, bytes)
    const corpus = await freezeSemanticCorpus({
        version: 'duplicate-location-v1',
        sources: [{ key: 'csv', path, format: 'csv', originalHash, origin: 'authored_fixture', privacy: 'cloud_authorized' }],
        cases: [
          {
            id: 'original-location',
            sourceKey: 'csv',
            scenario: 'duplicate-identifier-different-limit',
            expectedCapability: 'supported',
            gold: {
              state: 'draft',
              author: 'test',
              basis: 'Literal original row assertions; the wrong row is intentional.',
              question: 'Does row 3 contain the original SEM-017 limit 001?',
              expectedAnswer: 'No; row 3 contains 999.',
              facts: [{ id: 'limit', quote: 'SEM-017', required: ['SEM-017', '001'], location: { kind: 'sheet', region: 'A3:B3' } }]
            }
          }
        ]
      }),
      parsed = await parseCsv(path, undefined, {
        nativeArtifact: true,
        tableStructure: true,
        sourceIRContext: {
          rootRef: { vaultId: 'semantic-test', entityType: 'source', entityId: 'source' },
          snapshotHash: originalHash,
          parserProfileId: uuidv7(),
          revisionId
        }
      }),
      layout = createLogicalContentLayout(parsed.sourceIR!, parsed.semanticUnits!, revisionId),
      rows = analyseSemanticSnapshot(corpus, 'original-location', {
        revisionId,
        sourceIR: parsed.sourceIR!,
        units: parsed.semanticUnits!,
        unitTexts: parsed.semanticUnits!.map((unit) => ({ unitId: unit.unitId, text: layout.content(layout.bodies.get(unit.unitId)!) })),
        texts: parsed.sourceIR!.nodes.filter((node) => !!node.text).map((node) => ({ span: node.nativeRefs[0], text: node.text! })),
        projections: [],
        physical: null,
        wire: { tokens: [], embeddings: [] }
      })
    expect(rows.find((row) => row.dimension === 'structure')?.status).toBe('passed')
    expect(rows.find((row) => row.dimension === 'location')?.status).toBe('failed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('selects a complete structured record without letting another occurrence of its identifier hide it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-record-fields-'))
  try {
    const path = join(directory, 'original.json'),
      bytes = Buffer.from(
        '{"records":[{"id":"SEM-017","limit":13},{"id":"OTHER","limit":999}],"exceptions":{"SEM-017":{"approval":false}}}'
      ),
      originalHash = createHash('sha256').update(bytes).digest('hex'),
      revisionId = uuidv7(),
      { analyseSemanticSnapshot } = await import('./ragSemanticAnalysis')
    await writeFile(path, bytes)
    const input: SemanticCorpusInput = {
        version: 'structured-record-fields-v1',
        sources: [{ key: 'json', path, format: 'json', originalHash, origin: 'authored_fixture', privacy: 'cloud_authorized' }],
        cases: [
          {
            id: 'complete-record',
            sourceKey: 'json',
            scenario: 'record-with-field-aliases',
            expectedCapability: 'supported',
            gold: {
              state: 'draft',
              author: 'test',
              basis: 'Original JSON records authored independently of the candidate.',
              question: 'What is the limit for SEM-017?',
              expectedAnswer: '13',
              facts: [{ id: 'limit', quote: 'SEM-017', required: ['SEM-017', '13'], location: { kind: 'field' } }]
            }
          }
        ]
      },
      corpus = await freezeSemanticCorpus(input),
      parsed = await parseCode(path, 'json', {
        nativeArtifact: true,
        codeStructure: true,
        sourceIRContext: {
          rootRef: { vaultId: 'semantic-test', entityType: 'source', entityId: 'source' },
          snapshotHash: originalHash,
          parserProfileId: uuidv7(),
          revisionId
        }
      }),
      layout = createLogicalContentLayout(parsed.sourceIR!, parsed.semanticUnits!, revisionId),
      snapshot = {
        revisionId,
        sourceIR: parsed.sourceIR!,
        units: parsed.semanticUnits!,
        unitTexts: parsed.semanticUnits!.map((unit) => ({ unitId: unit.unitId, text: layout.content(layout.bodies.get(unit.unitId)!) })),
        texts: parsed.sourceIR!.nodes.filter((node) => !!node.text).map((node) => ({ span: node.nativeRefs[0], text: node.text! })),
        projections: [],
        physical: null,
        wire: { tokens: [], embeddings: [] }
      },
      rows = analyseSemanticSnapshot(corpus, 'complete-record', snapshot)
    expect(rows.find((row) => row.dimension === 'structure')?.status).toBe('passed')
    expect(rows.find((row) => row.dimension === 'location')?.status).toBe('passed')
    input.cases[0].gold.facts[0].required = ['SEM-017', '999']
    const wrong = analyseSemanticSnapshot(await freezeSemanticCorpus(input), 'complete-record', snapshot)
    expect(wrong.find((row) => row.dimension === 'structure')?.status).toBe('failed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
