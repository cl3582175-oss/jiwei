import { EMBEDDING_DIM } from '@shared/ai'
export class EmbeddingDimensionError extends Error {
  readonly code = 'DIMENSION_MISMATCH'
  constructor(
    readonly dim: number,
    readonly expected: number = EMBEDDING_DIM
  ) {
    super(`Embedding model returned ${dim} dimensions; expected ${expected}`)
    this.name = 'EmbeddingDimensionError'
  }
}
