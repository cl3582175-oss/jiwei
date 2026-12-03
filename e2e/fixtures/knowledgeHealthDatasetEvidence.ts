/** Read-only observer for an isolated Electron test vault. It creates no source,
 * gold, confirmation, evaluation result or runtime capability. */
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { storedAssetPath } from '../../src/main/services/assetPaths'

type CaseRow = {
  id: string
  version_id: string
  scenario: string
  format: string
  scope: string
  expected_atom_refs: string
  must_pass: number
  author: string
  status: string
  availability: string
  question_payload_id: string | null
  expected_answer_payload_id: string | null
}
type AtomRow = {
  id: string
  source_key: string
  root_type: string
  root_id: string
  original_hash: string
  native_spans: string
  human_origin: string
  availability: string
}

export function inspectDatasetStorage(directory: string, sourceId: string, datasetId: string | null) {
  const owner = realpathSync(directory),
    config = JSON.parse(readFileSync(join(owner, 'jiwei-config.json'), 'utf8')),
    dataDir = realpathSync(config.dataDir)
  if (dataDir !== owner && !dataDir.startsWith(owner + sep)) throw new Error('DATASET_TEST_VAULT_NOT_ISOLATED')
  const connection = openKnowledgeConnection(join(dataDir, 'jiwei.db'), { readonly: true })
  try {
    return connection.transaction(() => {
      const changesBefore = connection.prepare('SELECT total_changes() n').get(),
        source = connection
          .prepare('SELECT a.id,a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=? AND s.deleted_at IS NULL')
          .get(sourceId) as { id: string; ext: string } | undefined
      if (!source) throw new Error('DATASET_TEST_REAL_SOURCE_REQUIRED')
      const original = readFileSync(storedAssetPath(join(dataDir, 'assets'), source.id, source.ext)),
        rows = datasetId
          ? (connection
              .prepare(
                'SELECT id,version,state,collection_hash,frozen_at,annotation_provenance FROM eval_dataset_versions WHERE dataset_id=? ORDER BY version'
              )
              .all(datasetId) as {
              id: string
              version: number
              state: string
              collection_hash: string
              frozen_at: number | null
              annotation_provenance: string
            }[])
          : []
      const versions = rows.map((version) => {
        const cases = connection.prepare('SELECT * FROM eval_cases WHERE version_id=? ORDER BY id').all(version.id) as CaseRow[],
          atoms = connection
            .prepare('SELECT * FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id')
            .all(version.id) as AtomRow[],
          payloads = (
            connection
              .prepare(
                "SELECT id,scope_key,content_hash,bytes FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='dataset_version' AND json_extract(scope_key,'$[1]')=? ORDER BY id"
              )
              .all(version.id) as { id: string; scope_key: string; content_hash: string; bytes: Buffer }[]
          ).map((payload) => {
            const actualHash = payloadHash(payload.bytes)
            if (actualHash !== payload.content_hash) throw new Error('DATASET_TEST_PAYLOAD_HASH_MISMATCH')
            return { id: payload.id, scopeKey: payload.scope_key, contentHash: actualHash, bytes: payload.bytes.length }
          })
        return {
          ...version,
          caseIds: cases.map((value) => value.id),
          caseCount: cases.length,
          restrictedCases: cases.filter((value) => value.availability === 'restricted').length,
          casesWithBodies: cases.filter((value) => value.question_payload_id !== null || value.expected_answer_payload_id !== null).length,
          caseIdentityHash: payloadHash(
            JSON.stringify(
              cases.map((value) => ({
                id: value.id,
                versionId: value.version_id,
                scenario: value.scenario,
                format: value.format,
                scope: value.scope,
                expectedAtomRefs: value.expected_atom_refs,
                mustPass: value.must_pass,
                author: value.author,
                status: value.status
              }))
            )
          ),
          atomIds: atoms.map((value) => value.id),
          atomIdentityHash: payloadHash(
            JSON.stringify(
              atoms.map((value) => ({
                id: value.id,
                sourceKey: value.source_key,
                rootType: value.root_type,
                rootId: value.root_id,
                originalHash: value.original_hash,
                nativeSpans: value.native_spans,
                humanOrigin: value.human_origin
              }))
            )
          ),
          payloadCount: payloads.length,
          payloadFingerprint: payloadHash(JSON.stringify(payloads))
        }
      })
      const count = (table: string) => (connection.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n
      return {
        connectionReadOnly: connection.readonly,
        changesBefore,
        changesAfter: connection.prepare('SELECT total_changes() n').get(),
        original: { assetId: source.id, ext: source.ext, bytes: original.length, hash: payloadHash(original) },
        datasetCount: count('eval_datasets'),
        versions,
        evaluations: { plans: count('eval_plans'), cells: count('eval_expected_matrix'), runs: count('eval_runs') },
        modelAttempts: count('model_evidence_attempts'),
        credentialProviders: (
          connection.prepare('SELECT count(*) n FROM providers WHERE api_key_enc IS NOT NULL AND length(api_key_enc)>0').get() as {
            n: number
          }
        ).n,
        uiStates: JSON.stringify(connection.prepare('SELECT * FROM ui_states ORDER BY message_id,component_id').all())
      }
    })()
  } finally {
    connection.close()
  }
}
