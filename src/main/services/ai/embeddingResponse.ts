import { EmbeddingBatchResultSchema } from '@shared/ragCore'
import { EmbeddingDimensionError } from '../../lib/embeddingDimension'

export class EmbeddingResponseError extends Error {
  constructor(
    readonly code: 'PROVIDER_CONTRACT_INVALID' | 'INVALID_VECTOR' | 'EMBEDDING_PROVIDER_UNAVAILABLE',
    readonly status?: number
  ) {
    super(status === undefined ? code : `${code}: HTTP ${status}`)
    this.name = 'EmbeddingResponseError'
  }
}

/** Preserve the managed server's transport recovery signal without retaining unsafe native errors. */
class EmbeddingTransportError extends TypeError {
  readonly code = 'EMBEDDING_PROVIDER_UNAVAILABLE'
  constructor() {
    super('EMBEDDING_PROVIDER_UNAVAILABLE: fetch failed')
    this.name = 'EmbeddingTransportError'
  }
}

/** The invocation owns count/dimension. Provider metadata never supplies either. */
export function decodeEmbeddingResponse(body: unknown, inputCount: number, dimension: number): number[][] {
  const data = body !== null && typeof body === 'object' && 'data' in body ? body.data : undefined
  const items = Array.isArray(data)
    ? data.map((row: unknown) => {
        if (!row || typeof row !== 'object') return null
        return { index: 'index' in row ? row.index : undefined, vector: 'embedding' in row ? row.embedding : undefined }
      })
    : null
  const result = EmbeddingBatchResultSchema.safeParse({ inputCount, dimension, items })
  if (!result.success) {
    if (result.error.issues.some((issue) => issue.message === 'DIMENSION_MISMATCH')) {
      const wrong = items?.find((item) => Array.isArray(item?.vector) && item.vector.length !== dimension)
      if (wrong && Array.isArray(wrong.vector)) throw new EmbeddingDimensionError(wrong.vector.length, dimension)
    }
    const invalidVector = result.error.issues.some((issue) => issue.message === 'INVALID_VECTOR' || issue.path.includes('vector'))
    throw new EmbeddingResponseError(invalidVector ? 'INVALID_VECTOR' : 'PROVIDER_CONTRACT_INVALID')
  }
  return result.data.items.sort((a, b) => a.index - b.index).map((item) => item.vector)
}

/** Only transport construction and parsing are caught: authorization/session errors stay with their owner. */
export async function readEmbeddingResponse(
  send: () => Promise<Pick<Response, 'ok' | 'status' | 'json'>>,
  inputCount: number,
  dimension: number
): Promise<number[][]> {
  let response: Pick<Response, 'ok' | 'status' | 'json'>
  try {
    response = await send()
  } catch {
    throw new EmbeddingTransportError()
  }
  if (!response.ok) throw new EmbeddingResponseError('EMBEDDING_PROVIDER_UNAVAILABLE', response.status)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new EmbeddingResponseError('PROVIDER_CONTRACT_INVALID')
  }
  return decodeEmbeddingResponse(body, inputCount, dimension)
}

/** Full-vector normalization; legacy callers explicitly select their temporary512 slice first. */
export function normalizeEmbeddingVector(vector: number[], dimension: number): number[] {
  decodeEmbeddingResponse({ data: [{ index: 0, embedding: vector }] }, 1, dimension)
  // Scaling avoids squared-norm overflow/underflow, including subnormal inputs.
  const scale = vector.reduce((max, value) => Math.max(max, Math.abs(value)), 0)
  const scaled = vector.map((value) => value / scale)
  const norm = scaled.reduce((value, item) => Math.hypot(value, item), 0)
  const normalized = scaled.map((value) => value / norm)
  decodeEmbeddingResponse({ data: [{ index: 0, embedding: normalized }] }, 1, dimension)
  const stored = Float32Array.from(normalized)
  if (!stored.every(Number.isFinite) || !stored.some((value) => value !== 0)) throw new EmbeddingResponseError('INVALID_VECTOR')
  return normalized
}
