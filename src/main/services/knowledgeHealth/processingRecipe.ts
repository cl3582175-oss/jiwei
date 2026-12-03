import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, ProseBoundaryPolicySchema, EmbeddingProfileSchema } from '@shared/ragCore'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash } from '../../db/derivedPayloads'
import { insertProcessingRecipe, writeProcessingRecipeSelection } from '../../db/representationMetadata'
import { DocumentProsePoliciesSchema } from './proseConfiguration'

const RecipeSchema = z
  .strictObject({
    algorithm: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    parserProfileId: DomainIdSchema.nullable(),
    embeddingProfileId: DomainIdSchema.nullable(),
    prosePolicy: ProseBoundaryPolicySchema.optional(),
    prosePolicies: DocumentProsePoliciesSchema.optional()
  })
  .refine(
    (config) =>
      !config.prosePolicy ||
      (config.version >= 3 && config.parserProfileId !== null && config.embeddingProfileId === config.prosePolicy.profileId),
    'Prose policy requires a versioned parser and the same embedding profile'
  )
  .refine(
    (config) =>
      !config.prosePolicies ||
      (!config.prosePolicy &&
        config.algorithm === 'document-structure' &&
        config.version >= 4 &&
        config.parserProfileId !== null &&
        config.prosePolicies.every((policy) => policy.profileId === config.embeddingProfileId)),
    'Document prose policies require an exclusive versioned document recipe and the same embedding profile'
  )
export type ProcessingRecipe = z.infer<typeof RecipeSchema>
export type DocumentProjectionSelector = 'document-projection-v1' | 'pdf-projection-v1'
const selectorSchema = z.string().regex(/^[a-zA-Z0-9:_-]{1,128}$/)

/** Optimistic configuration metadata, not source/model permission. Preserve the
 * selected ID and monotonic revision through awaits, including change/restore. */
export function guardRecipeSelection(db: Database.Database, selector: string) {
  assertKnowledgeConnection(db)
  selectorSchema.parse(selector)
  const read = () => db.prepare('SELECT recipe_id,revision FROM processing_recipe_selection WHERE selector=?').get(selector)
  let expected = JSON.stringify(read())
  const assertCurrent = () => {
    assertKnowledgeConnection(db)
    if (JSON.stringify(read()) !== expected) throw new Error('RECIPE_SELECTION_CHANGED')
  }
  return {
    assertCurrent,
    select(recipeId: string) {
      db.transaction(() => {
        assertCurrent()
        selectRecipe(db, selector, recipeId)
        expected = JSON.stringify(read())
        assertCurrent()
      })()
    }
  }
}
/** Configuration metadata only: registering a recipe never admits a capability. */
export function registerRecipe(db: Database.Database, input: ProcessingRecipe): { id: string; hash: string } {
  assertKnowledgeConnection(db)
  const config = RecipeSchema.parse(input)
  for (const [table, id] of [
    ['parser_profiles', config.parserProfileId],
    ['embedding_profiles', config.embeddingProfileId]
  ])
    if (id && !db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id)) throw new Error('RECIPE_PROFILE_UNAVAILABLE')
  const policies = config.prosePolicies ?? (config.prosePolicy ? [config.prosePolicy] : [])
  if (policies.length) {
    const row = db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(config.embeddingProfileId) as {
      profile: string
      profile_hash: string
    }
    if (
      policies.some((policy) => row.profile_hash !== policy.profileHash) ||
      payloadHash(row.profile) !== row.profile_hash ||
      EmbeddingProfileSchema.parse(JSON.parse(row.profile)).model.mode !== 'local'
    )
      throw new Error('RECIPE_PROSE_PROFILE_MISMATCH')
  }
  const text = JSON.stringify(config),
    hash = payloadHash(text)
  const existing = db.prepare('SELECT id FROM processing_recipes WHERE config=? AND config_hash=?').get(text, hash) as
    { id: string } | undefined
  if (existing) return { id: existing.id, hash }
  const id = uuidv7()
  insertProcessingRecipe(db, id, text, hash)
  return { id, hash }
}
export function selectRecipe(db: Database.Database, selector: string, recipeId: string): void {
  assertKnowledgeConnection(db)
  selectorSchema.parse(selector)
  DomainIdSchema.parse(recipeId)
  if (!db.prepare('SELECT 1 FROM processing_recipes WHERE id=?').get(recipeId)) throw new Error('RECIPE_UNCONFIGURED')
  db.transaction(() => {
    const existing = db.prepare('SELECT recipe_id FROM processing_recipe_selection WHERE selector=?').get(selector) as
      { recipe_id: string } | undefined
    if (existing?.recipe_id !== recipeId) writeProcessingRecipeSelection(db, selector, recipeId, !!existing)
  })()
}
/** Immutable recipe identity used by completed retained revisions. Reading it
 * does not select a producer recipe or authorize another representation. */
export function readStoredRecipe(db: Database.Database, id: string): { id: string; hash: string; config: ProcessingRecipe } {
  assertKnowledgeConnection(db)
  DomainIdSchema.parse(id)
  const row = db.prepare('SELECT config,config_hash FROM processing_recipes WHERE id=?').get(id) as
    { config: string; config_hash: string } | undefined
  if (!row) throw new Error('RECIPE_UNCONFIGURED')
  if (payloadHash(row.config) !== row.config_hash) throw new Error('RECIPE_INTEGRITY')
  return { id, hash: row.config_hash, config: RecipeSchema.parse(JSON.parse(row.config)) }
}

export function readRecipeSelection(
  db: Database.Database,
  selector: string
): { id: string; hash: string; revision: number; config: ProcessingRecipe } {
  assertKnowledgeConnection(db)
  selectorSchema.parse(selector)
  const row = db
    .prepare(
      `SELECT r.id,r.config,r.config_hash,s.revision FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id WHERE s.selector=?`
    )
    .get(selector) as { id: string; config: string; config_hash: string; revision: number } | undefined
  if (!row) throw new Error('RECIPE_UNCONFIGURED')
  if (payloadHash(row.config) !== row.config_hash) throw new Error('RECIPE_INTEGRITY')
  return { id: row.id, hash: row.config_hash, revision: row.revision, config: RecipeSchema.parse(JSON.parse(row.config)) }
}
