import { app } from 'electron'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { EvidenceDependencyGraphSchema } from '../../src/shared/ragCore'

/** Fixture construction only, separate from every read-only observer. Restore
 * the old producer's unversioned complete graph on a real controlled reply;
 * the product must subsequently read it cold without rewriting its history. */
function seedLegacyMessage(directory: string, messageId: string, kind: 'mail' | 'catalog') {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('ISOLATED_FIXTURE_OWNER_REQUIRED')
  const connection = openKnowledgeConnection(join(directory, 'data', 'jiwei.db'))
  try {
    return connection.transaction(() => {
      const row = connection
        .prepare("SELECT content,context,steps FROM messages WHERE id=? AND role='assistant' AND status='done'")
        .get(messageId) as { content: string; context: string; steps: string | null } | undefined
      if (!row) throw new Error('ACTUAL_FINISHED_FIXTURE_REPLY_REQUIRED')
      const metadata = JSON.parse(row.context),
        graph = EvidenceDependencyGraphSchema.parse(metadata.evidenceDependencies),
        steps = JSON.parse(row.steps ?? '[]') as { tool: string; status: string }[]
      if (
        graph.artifactRef !== messageId ||
        graph.completeness !== 'legacy_unknown' ||
        !Array.isArray(steps) ||
        (kind === 'mail'
          ? !steps.some((step) => (step.tool === 'mail_read' || step.tool === 'mail_list') && step.status === 'done')
          : steps.length !== 0)
      )
        throw new Error('ACTUAL_OPAQUE_OBSERVATION_REQUIRED')
      const { inputProtocol: _protocol, ...unversioned } = graph,
        context = JSON.stringify({ ...metadata, evidenceDependencies: { ...unversioned, completeness: 'complete' } }),
        changed = connection
          .prepare(
            "UPDATE messages SET context=? WHERE id=? AND role='assistant' AND status='done' AND context=? AND content=? AND steps IS ?"
          )
          .run(context, messageId, row.context, row.content, row.steps).changes
      if (changed !== 1) throw new Error('FIXTURE_SEED_OWNER_CHANGED')
      return {
        kind: 'legacy-complete-fixture-v1',
        messageId,
        changedRows: changed,
        bodyHash: payloadHash(row.content),
        stepsHash: payloadHash(row.steps ?? ''),
        legacyContextHash: payloadHash(context)
      }
    })()
  } finally {
    connection.close()
  }
}

export const seedLegacyOpaqueMailMessage = (directory: string, messageId: string) => seedLegacyMessage(directory, messageId, 'mail')

/** The calling native test separately verifies the actual MCP descriptions in
 * HTTP input and zero tools/call requests before this one-row fixture write. */
export const seedLegacyCatalogMessage = (directory: string, messageId: string) => seedLegacyMessage(directory, messageId, 'catalog')
