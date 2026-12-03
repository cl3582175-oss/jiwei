import { z } from 'zod'
import type { PageResult } from '@shared/knowledgeHealth'
import { payloadHash } from '../../db/derivedPayloads'
import { freeze } from '../ai/representationEncoding'
import type { SourceOriginalReadRuntime, EvaluationReadPagination } from './evaluationReadRuntime'
import {
  KEY,
  schemaVersion,
  catalogSchema,
  listSchema,
  type StoredConfiguration,
  type EvaluationDefinitionConfiguration
} from './evaluationDefinitionEncoding'
export type { EvaluationDefinitionConfiguration } from './evaluationDefinitionEncoding'

export interface EvaluationDefinitionReadRuntime extends SourceOriginalReadRuntime {
  isDefinitionRegistered?(metricVersion: string): boolean
  pagination?: EvaluationReadPagination
}

export function loadEvaluationDefinitionCatalogIn(opened: SourceOriginalReadRuntime) {
  opened.assertNamespace()
  const row = opened.connection.prepare('SELECT value FROM settings WHERE key=?').get(KEY) as { value: string } | undefined
  try {
    return catalogSchema.parse(row ? JSON.parse(row.value) : { schemaVersion, configurations: [] })
  } catch {
    throw new Error('SCHEMA_INCOMPATIBLE')
  }
}
export function evaluationDefinitionDtoIn(
  opened: EvaluationDefinitionReadRuntime,
  value: StoredConfiguration
): EvaluationDefinitionConfiguration {
  const { createdBy: _createdBy, ...fields } = value,
    registered = opened.isDefinitionRegistered?.(value.metricVersion) ?? false
  return freeze({
    ...fields,
    evaluationMode: 'answer',
    dimension: 'answer_quality',
    unit: 'ratio',
    registration: { state: registered ? 'registered' : 'unconfigured', reasonCode: registered ? null : 'EVALUATION_PROTOCOL_UNAVAILABLE' }
  })
}
/** Metadata only. Registration is not a model/credential/price preflight and
 * grants no source or cloud access. Preview quotes those live owners later. */
export function listEvaluationDefinitionsIn(
  opened: EvaluationDefinitionReadRuntime,
  raw: unknown
): PageResult<EvaluationDefinitionConfiguration> {
  const input = listSchema.parse(raw)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const catalog = loadEvaluationDefinitionCatalogIn(opened),
    catalogHash = payloadHash(JSON.stringify(catalog))
  let offset = 0
  const pageIdentity = payloadHash(JSON.stringify({ vaultId: opened.vaultId, catalogHash, pageSize: input.pageSize }))
  if (opened.pagination) offset = opened.pagination.pageStart('evaluation_definitions', pageIdentity, input.cursor)
  else if (input.cursor) {
    try {
      const value = z
        .strictObject({
          vaultId: z.literal(opened.vaultId),
          catalogHash: z.literal(catalogHash),
          pageSize: z.literal(input.pageSize),
          offset: z.number().int().positive().max(catalog.configurations.length)
        })
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      if (Buffer.from(JSON.stringify(value)).toString('base64url') !== input.cursor) throw new Error('INVALID_INPUT')
      offset = value.offset
    } catch {
      throw new Error('INVALID_INPUT')
    }
  }
  const end = Math.min(offset + input.pageSize, catalog.configurations.length)
  return freeze({
    items: catalog.configurations.slice(offset, end).map((value) => evaluationDefinitionDtoIn(opened, value)),
    nextCursor: opened.pagination
      ? opened.pagination.nextPage('evaluation_definitions', pageIdentity, {
          offset,
          pageSize: input.pageSize,
          total: catalog.configurations.length
        })
      : end < catalog.configurations.length
        ? Buffer.from(JSON.stringify({ vaultId: opened.vaultId, catalogHash, pageSize: input.pageSize, offset: end })).toString('base64url')
        : null,
    total: { state: 'known', value: catalog.configurations.length, unit: 'configurations' }
  })
}
