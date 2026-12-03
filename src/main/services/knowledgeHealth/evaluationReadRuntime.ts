import type Database from 'better-sqlite3'
import type { KnowledgeAccess } from './accessPolicyTypes'

export interface SourceOriginalReadRuntime {
  readonly connection: Database.Database
  readonly vaultId: string
  assertNamespace(): string
  createAccess(): KnowledgeAccess
}
export interface EvaluationReadRuntime extends SourceOriginalReadRuntime {
  readonly actor: string
}

/** A foreign worker maps this single display channel to its parent-owned token.
 * Main adapters omit it and preserve the existing local cursor format. */
export interface EvaluationReadPagination {
  pageStart(channel: string, digest: string, token?: string): number
  nextPage(channel: string, digest: string, window: { offset: number; pageSize: number; total: number }): string | null
}
