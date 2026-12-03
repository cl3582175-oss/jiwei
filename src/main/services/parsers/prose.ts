import { createHash } from 'node:crypto'
import {
  EmbeddingProfileSchema,
  ProseBoundaryPolicySchema,
  ProseSegmentationSchema,
  type EmbeddingProfile,
  type ProseBoundaryPolicy,
  type ProseSourceFamily
} from '../../../shared/ragCore'
import { countEmbeddingInput, serializeEmbeddingInput, type ExactTokenCounter } from '../ai/tokenizer'
import { normalizeEmbeddingVector } from '../ai/embeddingResponse'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
export const proseRuntime = () => ({
  node: process.versions.node,
  v8: process.versions.v8,
  icu: process.versions.icu ?? 'unavailable',
  unicode: process.versions.unicode ?? 'unavailable'
})
export type SentenceRange = { start: number; end: number }
// Safety budgets only. Exceeding them retains structural/manual units; these
// limits never select a semantic boundary or truncate a scoring window.
const maxCandidates = 8192,
  maxWindowBytes = 16 * 1024 * 1024,
  maxVectorBytes = 32 * 1024 * 1024
function withinGroupBudget(profile: EmbeddingProfile, groups: Iterable<SentenceRange>, count: number): boolean {
  if (!Number.isSafeInteger(count * profile.outputDimension * 8) || count * profile.outputDimension * 8 > maxVectorBytes) return false
  const wrapperBytes = Buffer.byteLength(serializeEmbeddingInput(profile, 'doc', '').text)
  let bytes = 0
  for (const range of groups) {
    // Every code point occupies at most four UTF-8 bytes. This conservative
    // bound can be checked without copying any overlapping window strings.
    bytes += (range.end - range.start) * 4 + wrapperBytes
    if (bytes > maxWindowBytes) return false
  }
  return true
}
function slicePoints(text: string, range: SentenceRange): string {
  let point = 0,
    offset = 0,
    start = 0
  for (const char of text) {
    if (point === range.start) start = offset
    if (point === range.end) return text.slice(start, offset)
    point++
    offset += char.length
  }
  return text.slice(start, offset)
}
export interface ProseCandidate {
  at: number
  similarity: number
  decision: 'split' | 'continue' | 'uncertain'
  left: SentenceRange & { actualInputHash: string; tokens: number }
  right: SentenceRange & { actualInputHash: string; tokens: number }
}
export type ProseScores =
  | { state: 'suggested'; candidates: ProseCandidate[]; policyHash: string }
  | { state: 'unavailable' | 'not_applicable'; candidates: []; reasonCode: string }
export interface ProseModelSession {
  count: ExactTokenCounter
  embed(texts: string[]): Promise<number[][]>
  assertCurrent(): void
}

/** Candidate sentence spans only, not final logical units. Runtime and explicit
 * abbreviation rules belong to the frozen family policy. No host-locale default
 * and no UTF-16 index is exposed as a source code-point coordinate. */
export function segmentProseSentences(
  text: string,
  input: ProseBoundaryPolicy['segmentation']
): { state: 'ready'; ranges: SentenceRange[] } | { state: 'unavailable'; reasonCode: string } {
  const parsed = ProseSegmentationSchema.safeParse(input)
  if (!parsed.success) return { state: 'unavailable', reasonCode: 'PROSE_SEGMENTATION_POLICY_INVALID' }
  const config = parsed.data
  if (JSON.stringify(config.runtime) !== JSON.stringify(proseRuntime()))
    return { state: 'unavailable', reasonCode: 'PROSE_SEGMENTATION_RUNTIME_MISMATCH' }
  if (text.length > 16 * 1024 * 1024) return { state: 'unavailable', reasonCode: 'PROSE_RESOURCE_LIMIT' }
  let segmenter: Intl.Segmenter
  try {
    if (Intl.getCanonicalLocales(config.locale)[0] !== config.locale || !Intl.Segmenter.supportedLocalesOf([config.locale]).length)
      return { state: 'unavailable', reasonCode: 'PROSE_LOCALE_UNAVAILABLE' }
    segmenter = new Intl.Segmenter(config.locale, { granularity: 'sentence' })
    if (segmenter.resolvedOptions().locale !== config.locale) return { state: 'unavailable', reasonCode: 'PROSE_LOCALE_MISMATCH' }
  } catch {
    return { state: 'unavailable', reasonCode: 'PROSE_SEGMENTER_UNAVAILABLE' }
  }
  const ranges: SentenceRange[] = []
  let start = 0,
    end = 0,
    utf16 = 0,
    continued = false
  for (const part of segmenter.segment(text)) {
    if (part.index !== utf16) return { state: 'unavailable', reasonCode: 'PROSE_SEGMENTATION_INCOMPLETE' }
    utf16 += part.segment.length
    end += [...part.segment].length
    const tail = part.segment.trimEnd(),
      abbreviation = config.abbreviations.some((word) => {
        if (!tail.endsWith(word)) return false
        const before = [...tail.slice(0, tail.length - word.length)].at(-1)
        return !before || !/[\p{L}\p{N}_]/u.test(before)
      })
    continued = abbreviation
    if (!abbreviation) {
      ranges.push({ start, end })
      start = end
    }
    if (ranges.length > 100000) return { state: 'unavailable', reasonCode: 'PROSE_RESOURCE_LIMIT' }
  }
  if (continued) ranges.push({ start, end })
  if (utf16 !== text.length) return { state: 'unavailable', reasonCode: 'PROSE_SEGMENTATION_INCOMPLETE' }
  return { state: 'ready', ranges }
}

/** Pure complete-input candidate computation, NOT calibration/admission or a
 * model/persistence grant. The main owner must validate the policy's actual
 * frozen calibration before using suggestions. Generated fixture policies do
 * not establish that authority or semantic quality. */
export async function scoreProseBoundaries(
  input: {
    text: string
    sourceFamily: ProseSourceFamily
    profile: EmbeddingProfile
    profileHash: string
    policy: ProseBoundaryPolicy
  },
  session: ProseModelSession
): Promise<ProseScores> {
  session.assertCurrent()
  const checked = ProseBoundaryPolicySchema.safeParse(input.policy),
    profileInput = EmbeddingProfileSchema.safeParse(input.profile),
    unavailable = (reasonCode: string): ProseScores => ({ state: 'unavailable', candidates: [], reasonCode })
  if (!checked.success) return unavailable('PROSE_POLICY_INVALID')
  if (!profileInput.success) return unavailable('PROSE_PROFILE_INVALID')
  const policy = checked.data,
    profile = profileInput.data
  if (profile.model.mode !== 'local') return unavailable('PROSE_LOCAL_PROFILE_REQUIRED')
  if (policy.sourceFamily !== input.sourceFamily) return unavailable('PROSE_SOURCE_FAMILY_MISMATCH')
  if (profile.id !== policy.profileId || input.profileHash !== policy.profileHash || sha(JSON.stringify(profile)) !== input.profileHash)
    return unavailable('PROSE_PROFILE_MISMATCH')
  const segmented = segmentProseSentences(input.text, policy.segmentation)
  if (segmented.state !== 'ready') return unavailable(segmented.reasonCode)
  const ranges = segmented.ranges
  if (ranges.length < 2) return { state: 'not_applicable', candidates: [], reasonCode: 'PROSE_NO_SENTENCE_BOUNDARY' }
  if (ranges.length - 1 > maxCandidates) return unavailable('PROSE_RESOURCE_LIMIT')
  if (profile.maxInputTokens.state !== 'known') return unavailable('PROSE_CAPACITY_UNKNOWN')
  const groups = new Map<string, SentenceRange>(),
    pairs: { at: number; left: string; right: string }[] = []
  const group = (range: SentenceRange) => {
    const key = `${range.start}:${range.end}`
    groups.set(key, range)
    return key
  }
  for (let i = 1; i < ranges.length; i++) {
    const left = { start: ranges[Math.max(0, i - policy.groupSentences)].start, end: ranges[i - 1].end },
      right = { start: ranges[i].start, end: ranges[Math.min(ranges.length, i + policy.groupSentences) - 1].end }
    pairs.push({ at: ranges[i].start, left: group(left), right: group(right) })
  }
  if (!withinGroupBudget(profile, groups.values(), groups.size)) return unavailable('PROSE_RESOURCE_LIMIT')
  const chars = [...input.text]
  const encoded = await encodeGroups(
    profile,
    new Map(
      [...groups].map(([key, range]) => [
        key,
        {
          ...range,
          text: chars.slice(range.start, range.end).join('')
        }
      ])
    ),
    session
  )
  if (encoded.state !== 'encoded') return unavailable(encoded.reasonCode)
  const prepared = encoded.groups
  const reference = (key: string) => {
    const { start, end, actualInputHash, tokens } = prepared.get(key)!
    return { start, end, actualInputHash, tokens }
  }
  const candidates = pairs.map((pair): ProseCandidate => {
    const a = prepared.get(pair.left)!.vector!,
      b = prepared.get(pair.right)!.vector!,
      similarity = cosine(a, b)
    return {
      at: pair.at,
      similarity,
      decision:
        similarity <= policy.criterion.splitAtMost ? 'split' : similarity >= policy.criterion.continueAtLeast ? 'continue' : 'uncertain',
      left: reference(pair.left),
      right: reference(pair.right)
    }
  })
  session.assertCurrent()
  return { state: 'suggested', candidates, policyHash: sha(JSON.stringify(policy)) }
}

type EncodedGroup = SentenceRange & { actualInputHash: string; tokens: number; vector: number[] }
const cosine = (a: number[], b: number[]) =>
  Math.max(
    -1,
    Math.min(
      1,
      a.reduce((sum, value, index) => sum + value * b[index], 0)
    )
  )

/** Count the complete set before encoding; no prefix, partial scoring result,
 * source-title substitution, or transport split of a semantic group. */
async function encodeGroups(
  profile: EmbeddingProfile,
  groups: Map<string, SentenceRange & { text: string }>,
  session: ProseModelSession
): Promise<{ state: 'encoded'; groups: Map<string, EncodedGroup> } | { state: 'unavailable'; reasonCode: string }> {
  const unavailable = (reasonCode: string) => ({ state: 'unavailable' as const, reasonCode })
  if (profile.maxInputTokens.state !== 'known') return unavailable('PROSE_CAPACITY_UNKNOWN')
  const prepared = new Map<string, SentenceRange & { text: string; actualInputHash: string; tokens: number }>()
  for (const [key, range] of groups) {
    session.assertCurrent()
    const serialized = serializeEmbeddingInput(profile, 'doc', range.text)
    if (serialized.text.length > 32768) return unavailable('PROSE_GROUP_TRANSPORT_LIMIT')
    const counted = await countEmbeddingInput(serialized, session.count)
    session.assertCurrent()
    if (counted.tokens.state !== 'known') return unavailable('PROSE_TOKEN_COUNT_UNAVAILABLE')
    if (counted.tokens.value > profile.maxInputTokens.value) return unavailable('PROSE_GROUP_OVERSIZE')
    prepared.set(key, {
      start: range.start,
      end: range.end,
      text: counted.text,
      actualInputHash: counted.actualInputHash,
      tokens: counted.tokens.value
    })
  }
  const encoded = new Map<string, EncodedGroup>()
  for (const [key, item] of prepared) {
    session.assertCurrent()
    const vectors = await session.embed([item.text])
    session.assertCurrent()
    if (vectors.length !== 1) return unavailable('PROSE_VECTOR_COUNT_INVALID')
    let vector: number[]
    try {
      vector = normalizeEmbeddingVector(vectors[0], profile.outputDimension)
    } catch {
      return unavailable('PROSE_VECTOR_INVALID')
    }
    const { text: _text, ...reference } = item
    encoded.set(key, { ...reference, vector })
  }
  return { state: 'encoded', groups: encoded }
}

/** Whole local sentence windows on two sides of a structural boundary. This
 * numeric operation supplies calibration/suggestion evidence, not policy or
 * human-label authority; it never invents a paragraph-joining separator. */
export async function compareProseSentenceGroups(
  input: {
    left: string
    right: string
    segmentation: ProseBoundaryPolicy['segmentation']
    groupSentences: number
    profile: EmbeddingProfile
    profileHash: string
  },
  session: ProseModelSession
): Promise<
  | { state: 'compared'; similarity: number; left: ProseCandidate['left']; right: ProseCandidate['right'] }
  | { state: 'unavailable'; reasonCode: string }
> {
  session.assertCurrent()
  const unavailable = (reasonCode: string) => ({ state: 'unavailable' as const, reasonCode }),
    parsed = EmbeddingProfileSchema.safeParse(input.profile)
  if (!parsed.success || parsed.data.model.mode !== 'local') return unavailable('PROSE_LOCAL_PROFILE_REQUIRED')
  const profile = parsed.data
  if (sha(JSON.stringify(profile)) !== input.profileHash) return unavailable('PROSE_PROFILE_MISMATCH')
  if (!Number.isSafeInteger(input.groupSentences) || input.groupSentences < 1 || input.groupSentences > 64)
    return unavailable('PROSE_GROUP_POLICY_INVALID')
  const left = segmentProseSentences(input.left, input.segmentation),
    right = segmentProseSentences(input.right, input.segmentation)
  if (left.state !== 'ready') return unavailable(left.reasonCode)
  if (right.state !== 'ready') return unavailable(right.reasonCode)
  if (!left.ranges.length || !right.ranges.length) return unavailable('PROSE_EMPTY_GROUP')
  const leftRange = { start: left.ranges[Math.max(0, left.ranges.length - input.groupSentences)].start, end: left.ranges.at(-1)!.end },
    rightRange = { start: 0, end: right.ranges[Math.min(input.groupSentences, right.ranges.length) - 1].end }
  if (!withinGroupBudget(profile, [leftRange, rightRange], 2)) return unavailable('PROSE_RESOURCE_LIMIT')
  const encoded = await encodeGroups(
    profile,
    new Map([
      ['left', { ...leftRange, text: slicePoints(input.left, leftRange) }],
      ['right', { ...rightRange, text: slicePoints(input.right, rightRange) }]
    ]),
    session
  )
  if (encoded.state !== 'encoded') return unavailable(encoded.reasonCode)
  const a = encoded.groups.get('left')!,
    b = encoded.groups.get('right')!,
    reference = (group: EncodedGroup) => ({
      start: group.start,
      end: group.end,
      actualInputHash: group.actualInputHash,
      tokens: group.tokens
    })
  session.assertCurrent()
  return { state: 'compared', similarity: cosine(a.vector, b.vector), left: reference(a), right: reference(b) }
}
