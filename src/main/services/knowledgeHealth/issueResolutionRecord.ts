import type Database from 'better-sqlite3'
import { z } from 'zod'
import { DomainIdSchema, Sha256Schema, SourceRefSchema } from '@shared/ragCore'
import { IssueResolutionSelectionSchema, IssueHumanComparisonSchema } from '@shared/knowledgeIssueResolution'
import { payloadScopeKey, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'

export const issueResolutionScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `issue_resolution:${id}`,
  lifecycle: 'issue-resolution-v1'
})
export const issueResolutionProofSchema = z.strictObject({
  issueId: DomainIdSchema,
  originalRunId: DomainIdSchema,
  originalMessageId: z.string(),
  originalAnswerHash: Sha256Schema,
  evalRunId: DomainIdSchema,
  evalPlanId: DomainIdSchema,
  caseId: DomainIdSchema,
  datasetVersionId: DomainIdSchema,
  resultIds: z.array(DomainIdSchema).min(1),
  frozenN: z.number().int().positive(),
  candidateManifestId: DomainIdSchema,
  publicationId: DomainIdSchema,
  activeSequence: z.number().int().nonnegative(),
  verificationRunId: DomainIdSchema,
  verificationMessageId: z.string(),
  verificationAnswerHash: Sha256Schema,
  originals: z.array(z.strictObject({ root: SourceRefSchema, originalHash: Sha256Schema })).min(1)
})
export const frozenIssueResolutionSchema = z.strictObject({
  schemaVersion: z.literal('issue-resolution-v1'),
  actor: z.string().min(1).max(128),
  selection: IssueResolutionSelectionSchema,
  issueId: DomainIdSchema,
  issueIdentity: z.string().min(1).max(256),
  expectedIssueVersion: z.number().int().nonnegative().safe(),
  proofHash: Sha256Schema,
  proof: issueResolutionProofSchema,
  comparison: IssueHumanComparisonSchema
})
export type IssueResolutionPreviewRow = {
  id: string
  feedback_id: string
  issue_id: string
  actor: string
  expected_version: number
  proof_hash: string
  payload_scope_key: string
  data_payload_id: string | null
  expires_at: number
  consumed_at: number | null
}
export function readIssueResolutionRecord(db: Database.Database, row: IssueResolutionPreviewRow) {
  if (!row.data_payload_id || row.payload_scope_key !== payloadScopeKey(issueResolutionScope(row.id))) throw new Error('NO_PAYLOAD')
  const size = db.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.data_payload_id) as { n: number } | undefined
  if (!size || size.n > 256 * 1024) throw new Error('NO_PAYLOAD')
  const bytes = readDerivedPayload(db, row.data_payload_id, issueResolutionScope(row.id))
  if (!bytes) throw new Error('NO_PAYLOAD')
  try {
    const value = frozenIssueResolutionSchema.parse(JSON.parse(bytes.toString()))
    if (
      value.actor !== row.actor ||
      value.issueId !== row.issue_id ||
      value.selection.feedbackId !== row.feedback_id ||
      value.expectedIssueVersion !== row.expected_version ||
      value.proofHash !== row.proof_hash ||
      value.proof.issueId !== value.issueId
    )
      throw new Error('STALE_PREVIEW')
    return value
  } finally {
    bytes.fill(0)
  }
}
