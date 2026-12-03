import type { EmbeddingProfile, Measured } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'

export interface SerializedEmbeddingInput {
  readonly text: string
  readonly actualInputHash: string
  readonly representationContextHash: string
}
export interface CountedEmbeddingInput extends SerializedEmbeddingInput {
  readonly tokens: Measured<number>
}
export type ExactTokenCounter = (input: string) => Promise<Measured<number>>

/** Transport bounds decide when to divide losslessly. They are not token evidence. */
export function canCountEmbeddingInput(text: string, maxInputBytes?: number): boolean {
  return text.length <= 32768 && (maxInputBytes === undefined || Buffer.byteLength(text) <= maxInputBytes)
}

/** Templates are single-placeholder literals, never executable expressions. Serialize only once. */
export function serializeEmbeddingInput(
  profile: EmbeddingProfile,
  kind: 'query' | 'doc',
  text: string,
  title = '',
  context = ''
): SerializedEmbeddingInput {
  const render = (template: string, marker: string, value: string): string => {
    if (!template) {
      if (value) throw new Error('EMBEDDING_TEMPLATE_UNSUPPORTED')
      return ''
    }
    if (template.split(marker).length !== 2) throw new Error('EMBEDDING_TEMPLATE_INVALID')
    return template.replace(marker, () => value)
  }
  const titlePart = kind === 'doc' ? render(profile.titleTemplate, '{title}', title || (profile.titleTemplate ? 'none' : '')) : ''
  const contextPart = render(profile.contextTemplate, '{context}', context)
  const input = (kind === 'query' ? profile.queryInstruction : profile.documentInstruction) + titlePart + contextPart + text
  return Object.freeze({
    text: input,
    actualInputHash: payloadHash(input),
    representationContextHash: payloadHash(JSON.stringify({ kind, title: kind === 'doc' ? title : '', context }))
  })
}

export async function countEmbeddingInput(input: SerializedEmbeddingInput, count: ExactTokenCounter): Promise<CountedEmbeddingInput> {
  const tokens = await count(input.text)
  if (tokens.state === 'known' && (!Number.isSafeInteger(tokens.value) || tokens.value < 1))
    throw new Error('EMBEDDING_TOKEN_COUNT_INVALID')
  return Object.freeze({ ...input, tokens: Object.freeze(tokens) })
}
export function assertInputCapacity(profile: EmbeddingProfile, input: CountedEmbeddingInput): void {
  if (profile.maxInputTokens.state !== 'known') throw new Error('EMBEDDING_CAPACITY_UNKNOWN')
  if (input.tokens.state !== 'known') throw new Error('EMBEDDING_TOKEN_COUNT_UNKNOWN')
  if (input.tokens.value > profile.maxInputTokens.value) throw new Error('EMBEDDING_INPUT_OVERSIZE')
}

/** llama.cpp tokenization on the same leased model/session as the actual request. */
export async function countLlamaTokens(url: string, input: string, signal?: AbortSignal): Promise<Measured<number>> {
  const response = await fetch(`${url}/tokenize`, {
    method: 'POST',
    // Keep provenance checks between requests from reusing an idle native
    // HTTP socket that the runtime has already retired. No request is retried.
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    signal,
    body: JSON.stringify({ content: input, add_special: true, with_pieces: false })
  })
  if (!response.ok) throw new Error(`EMBEDDING_TOKENIZER_HTTP_${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error('EMBEDDING_TOKENIZER_RESPONSE_INVALID')
  }
  const tokens = (body as { tokens?: unknown })?.tokens
  if (!Array.isArray(tokens) || !tokens.length || tokens.some((t) => !Number.isSafeInteger(t)))
    throw new Error('EMBEDDING_TOKENIZER_RESPONSE_INVALID')
  return { state: 'known', value: tokens.length, unit: 'tokens' }
}

export interface CountedEmbeddingProjection extends CountedEmbeddingInput {
  /** UTF-16 offsets into the actual frozen input, not SourceIR/native IDs. */
  readonly range: { start: number; end: number }
}
/** Transport packaging only: conserve every input character, prefer existing
 * paragraph/sentence boundaries, then split oversized runs at code-point edges.
 * Exact counts include the selected role's real templates on every projection. */
export async function projectEmbeddingInput(
  profile: EmbeddingProfile,
  text: string,
  count: ExactTokenCounter,
  guard: () => void,
  maxInputBytes?: number
): Promise<CountedEmbeddingProjection[]> {
  if (profile.maxInputTokens.state !== 'known') throw new Error('EMBEDDING_CAPACITY_UNKNOWN')
  if (text.length > 8_000_000) throw new Error('SIMILARITY_INPUT_RESOURCE_LIMIT')
  const pending = [{ start: 0, end: text.length }],
    result: CountedEmbeddingProjection[] = []
  while (pending.length) {
    guard()
    if (result.length + pending.length > 4096) throw new Error('SIMILARITY_PROJECTION_RESOURCE_LIMIT')
    const range = pending.pop()!,
      body = text.slice(range.start, range.end)
    // Avoid sending an arbitrarily large body to the tokenizer. This is only an
    // upper transport bound; acceptance always requires the actual token count.
    const serialized = serializeEmbeddingInput(profile, 'doc', body)
    const counted = canCountEmbeddingInput(serialized.text, maxInputBytes) ? await countEmbeddingInput(serialized, count) : null
    guard()
    if (counted?.tokens.state === 'known' && counted.tokens.value <= profile.maxInputTokens.value) {
      result.push(Object.freeze({ ...counted, range: Object.freeze(range) }))
      continue
    }
    if (counted && counted.tokens.state !== 'known') throw new Error('EMBEDDING_TOKEN_COUNT_UNKNOWN')
    if (body.length < 2) throw new Error('EMBEDDING_INPUT_OVERSIZE')
    const middle = Math.floor(body.length / 2),
      low = Math.floor(body.length / 4),
      high = Math.ceil((body.length * 3) / 4)
    let split = -1,
      gap = Infinity
    for (let i = low; i < high; i++) {
      if (/[\n。！？.!?]/.test(body[i]) && Math.abs(i + 1 - middle) < gap) {
        split = i + 1
        gap = Math.abs(split - middle)
      }
    }
    if (split <= 0 || split >= body.length) split = middle
    if (/^[\uDC00-\uDFFF]$/.test(body[split]) && /^[\uD800-\uDBFF]$/.test(body[split - 1])) split++
    if (split >= body.length) throw new Error('EMBEDDING_INPUT_OVERSIZE')
    const at = range.start + split
    pending.push({ start: at, end: range.end }, { start: range.start, end: at })
  }
  return result
}
