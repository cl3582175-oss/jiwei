import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import type { EmbeddingProfile, ProseBoundaryPolicy } from '../../../../shared/ragCore'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const runtime = () => ({
  node: process.versions.node,
  v8: process.versions.v8,
  icu: process.versions.icu!,
  unicode: process.versions.unicode!
})
function fixture() {
  const profile: EmbeddingProfile = {
      id: uuidv7(),
      model: { mode: 'local', artifactHash: 'a'.repeat(64), modelId: 'engineering-score-vectors-only' },
      adapter: 'engineering',
      adapterVersion: '1',
      normalizationVersion: '1',
      serializationVersion: 'engineering-doc-v1',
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
    },
    profileHash = sha(JSON.stringify(profile)),
    policy: ProseBoundaryPolicy = {
      version: 'sentence-group-v1' as const,
      sourceFamily: 'native_note' as const,
      profileId: profile.id,
      profileHash,
      segmentation: { algorithm: 'intl-sentence-v1' as const, locale: 'en', abbreviations: ['Dr.'], runtime: runtime() },
      groupSentences: 1,
      criterion: {
        version: 'cosine-hysteresis-v1' as const,
        splitAtMost: 0.25,
        continueAtLeast: 0.75,
        merge: 'compatible_siblings' as const
      },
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
    }
  // This is a pure-engine fixture policy, not an admitted human calibration.
  // The production owner must validate the referenced actual frozen dataset.
  return { profile, profileHash, policy, sourceFamily: 'native_note' as const }
}
type Configuration = ReturnType<typeof fixture>
interface Candidate {
  at: number
  similarity: number
  decision: 'split' | 'continue' | 'uncertain'
  left: { start: number; end: number; actualInputHash: string; tokens: number }
  right: { start: number; end: number; actualInputHash: string; tokens: number }
}
type Scores =
  { state: 'suggested'; candidates: Candidate[]; policyHash: string } | { state: 'unavailable'; candidates: []; reasonCode: string }
type Session = {
  assertCurrent(): void
  count(text: string): Promise<{ state: 'known'; value: number } | { state: 'unknown'; value: null; reasonCode: string }>
  embed(texts: string[]): Promise<number[][]>
}
async function api() {
  const module = await vi
    .importActual<{
      segmentProseSentences(
        text: string,
        config: Configuration['policy']['segmentation']
      ): { state: 'ready'; ranges: { start: number; end: number }[] } | { state: 'unavailable'; reasonCode: string }
      scoreProseBoundaries(input: Configuration & { text: string }, session: Session): Promise<Scores>
      compareProseSentenceGroups(
        input: Pick<Configuration, 'profile' | 'profileHash'> & {
          left: string
          right: string
          segmentation: ProseBoundaryPolicy['segmentation']
          groupSentences: number
        },
        session: Session
      ): Promise<
        | { state: 'compared'; similarity: number; left: Candidate['left']; right: Candidate['right'] }
        | { state: 'unavailable'; reasonCode: string }
      >
    }>('../prose')
    .catch(() => null)
  expect(module?.scoreProseBoundaries, 'complete sentence-group coherence computation must exist').toBeTypeOf('function')
  return module!
}
function model() {
  const sent: string[] = [],
    counted: string[] = [],
    vectors: Record<string, number[]> = { 'doc:Alpha. ': [1, 0], 'doc:Beta. ': [0, 1], 'doc:Gamma.': [0, 1] }
  const session: Session = {
    assertCurrent() {},
    count: async (text) => {
      counted.push(text)
      return { state: 'known', value: Buffer.byteLength(text) + 2 }
    },
    embed: async (texts) =>
      texts.map((text) => {
        if (!vectors[text]) throw new Error('unexpected model input: ' + text)
        sent.push(text)
        return vectors[text]
      })
  }
  return { session, sent, counted }
}

it.each(['overlapping-text', 'candidate-work', 'vector-storage'] as const)(
  'refuses an aggregate %s workload before constructing/sending model windows',
  async (workload) => {
    const config = fixture(),
      observed = model(),
      { scoreProseBoundaries } = await api()
    let text: string
    if (workload === 'overlapping-text') {
      config.policy.groupSentences = 64
      text = ('A'.repeat(298) + '. ').repeat(1000)
    } else if (workload === 'candidate-work') text = Array.from({ length: 10000 }, (_, index) => `Sentence${index}. `).join('')
    else {
      config.profile = { ...config.profile, outputDimension: 8192 }
      config.profileHash = sha(JSON.stringify(config.profile))
      config.policy.profileHash = config.profileHash
      text = Array.from({ length: 1200 }, (_, index) => `Sentence${index}. `).join('')
    }
    observed.session.count = async () => {
      throw new Error('UNEXPECTED_COUNT_BEFORE_RESOURCE_PREFLIGHT')
    }
    const result = await scoreProseBoundaries({ ...config, text }, observed.session)
    expect(result).toEqual({ state: 'unavailable', candidates: [], reasonCode: 'PROSE_RESOURCE_LIMIT' })
    expect(observed.sent).toEqual([])
  }
)

it('uses reversible code-point sentence ranges and preserves abbreviations, decimals, quotes, CRLF and astral text', async () => {
  const { segmentProseSentences } = await api(),
    text = 'Dr. Li paid 3.14. “下一句😀。”\r\nLast fact!',
    result = segmentProseSentences(text, fixture().policy.segmentation)
  expect(result.state).toBe('ready')
  if (result.state !== 'ready') throw new Error('unexpected unavailable segmentation')
  const points = [...text]
  expect(result.ranges.map((range) => points.slice(range.start, range.end).join(''))).toEqual([
    'Dr. Li paid 3.14. ',
    '“下一句😀。”\r\n',
    'Last fact!'
  ])
  expect(result.ranges.map((range) => points.slice(range.start, range.end).join('')).join('')).toBe(text)
})

it('scores complete adjacent sentence groups with frozen policy and actual input/count evidence', async () => {
  const { scoreProseBoundaries } = await api(),
    data = fixture(),
    observed = model(),
    result = await scoreProseBoundaries({ ...data, text: 'Alpha. Beta. Gamma.' }, observed.session)
  expect(result.state).toBe('suggested')
  if (result.state !== 'suggested') throw new Error('unexpected unavailable coherence')
  expect(result.candidates.map(({ at, similarity, decision }) => ({ at, similarity, decision }))).toEqual([
    { at: 7, similarity: 0, decision: 'split' },
    { at: 13, similarity: 1, decision: 'continue' }
  ])
  expect(result.candidates[0].left).toEqual({ start: 0, end: 7, actualInputHash: sha('doc:Alpha. '), tokens: 13 })
  expect(result.candidates[1].right).toEqual({ start: 13, end: 19, actualInputHash: sha('doc:Gamma.'), tokens: 12 })
  expect(result.policyHash).toBe(sha(JSON.stringify(data.policy)))
  expect(observed.sent).toEqual(['doc:Alpha. ', 'doc:Beta. ', 'doc:Gamma.'])
})

it.each(['runtime', 'family', 'profile', 'cloud'] as const)('refuses %s mismatch before sending any sentence group', async (fault) => {
  const data = fixture(),
    observed = model(),
    { scoreProseBoundaries } = await api()
  if (fault === 'runtime') data.policy.segmentation.runtime.icu = 'other-runtime'
  if (fault === 'family') data.policy.sourceFamily = 'recognition'
  if (fault === 'profile') data.policy.profileHash = '0'.repeat(64)
  if (fault === 'cloud')
    data.profile = {
      ...data.profile,
      model: {
        mode: 'remote',
        requested: 'test',
        served: null,
        identity: { state: 'opaque' },
        providerConfigurationRevision: uuidv7(),
        endpointIdentity: 'a'.repeat(64),
        credentialRef: 'test'
      }
    }
  const result = await scoreProseBoundaries({ ...data, text: 'Alpha. Beta. Gamma.' }, observed.session)
  expect(result).toMatchObject({ state: 'unavailable', candidates: [] })
  expect(observed.sent).toEqual([])
  expect(observed.counted).toEqual([])
  if (fault === 'cloud') expect(result).toMatchObject({ reasonCode: 'PROSE_LOCAL_PROFILE_REQUIRED' })
})

it.each(['oversize', 'unknown_count'] as const)('keeps %s groups unjudged without prefix encoding or partial proposals', async (fault) => {
  const data = fixture(),
    observed = model(),
    { scoreProseBoundaries } = await api()
  if (fault === 'oversize') data.profile = { ...data.profile, maxInputTokens: { state: 'known', value: 12 } }
  else observed.session.count = async () => ({ state: 'unknown', value: null, reasonCode: 'ENGINEERING_UNAVAILABLE' })
  data.profileHash = sha(JSON.stringify(data.profile))
  data.policy.profileHash = data.profileHash
  expect(await scoreProseBoundaries({ ...data, text: 'Alpha. Beta. Gamma.' }, observed.session)).toMatchObject({
    state: 'unavailable',
    candidates: []
  })
  expect(observed.sent).toEqual([])
})

it('propagates revocation after a real count boundary and never sends a group afterwards', async () => {
  const data = fixture(),
    observed = model(),
    { scoreProseBoundaries } = await api()
  let allowed = true
  observed.session.assertCurrent = () => {
    if (!allowed) throw new Error('SOURCE_UNAUTHORIZED')
  }
  observed.session.count = async (text) => {
    allowed = false
    return { state: 'known', value: Buffer.byteLength(text) + 2 }
  }
  await expect(scoreProseBoundaries({ ...data, text: 'Alpha. Beta. Gamma.' }, observed.session)).rejects.toThrow('SOURCE_UNAUTHORIZED')
  expect(observed.sent).toEqual([])
})

it('compares only the explicitly frozen adjacent sentence windows at a structural boundary, without inventing a separator', async () => {
  const { compareProseSentenceGroups } = await api(),
    data = fixture(),
    observed = model(),
    result = await compareProseSentenceGroups(
      {
        profile: data.profile,
        profileHash: data.profileHash,
        segmentation: data.policy.segmentation,
        groupSentences: 1,
        left: 'Unrelated earlier sentence. Alpha. ',
        right: 'Beta. Gamma.'
      },
      observed.session
    )
  expect(result).toEqual({
    state: 'compared',
    similarity: 0,
    left: { start: 28, end: 35, actualInputHash: sha('doc:Alpha. '), tokens: 13 },
    right: { start: 0, end: 6, actualInputHash: sha('doc:Beta. '), tokens: 12 }
  })
  expect(observed.sent).toEqual(['doc:Alpha. ', 'doc:Beta. '])
})
