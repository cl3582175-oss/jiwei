import { closeDatabase, getSqlite, openDatabase } from '../../src/main/db'
import { assertKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { realpathSync } from 'node:fs'
import { createKnowledgeAccess } from '../../src/main/services/knowledgeHealth/access'
import { jobConfigurationHash } from '../../src/main/services/knowledgeHealth/jobInput'
import { stopAndWait, withInstalledEmbeddingSession } from '../../src/main/services/ai/localEmbedding'

export interface EmbeddingAuthorityProbe {
  dbPath: string
  vaultId: string
  noteId: string
  operation: 'count' | 'embed'
  action: 'none' | 'revoke' | 'cancel' | 'stop' | 'configuration'
  boundary: 'before' | 'settled'
}

/** Real installed runtime plus live isolated-vault ACL. The transport observer
 * only counts local endpoint/status metadata; request/response bytes stay private. */
export async function probeInstalledEmbeddingAuthority(input: EmbeddingAuthorityProbe) {
  await openDatabase()
  const connection = getSqlite()
  if (assertKnowledgeConnection(connection) !== realpathSync(input.dbPath)) throw new Error('ISOLATED_DATABASE_MISMATCH')
  const access = createKnowledgeAccess(connection, input.vaultId),
    policy = access.policyStamp(),
    configuration = jobConfigurationHash(connection),
    controller = new AbortController(),
    beforeSettings = connection.prepare("SELECT value FROM settings WHERE key='retrieval'").get() as { value: string } | undefined,
    endpoint = input.operation === 'count' ? '/tokenize' : '/v1/embeddings',
    originalFetch = globalThis.fetch
  const observation = {
    action: input.action,
    boundary: input.boundary,
    operation: input.operation,
    ownerCalls: 0,
    directOwnerCalls: 0,
    endpointCalls: 0,
    settledStatuses: [] as number[],
    boundaryApplied: false,
    delivered: false,
    resultShape: null as { kind: 'tokens'; known: boolean } | { kind: 'vectors'; count: number; dimension: number } | null,
    error: null as string | null
  }
  const applyBoundary = async () => {
    observation.boundaryApplied = true
    if (input.action === 'revoke') connection.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(input.noteId)
    else if (input.action === 'cancel') controller.abort(new Error('OWNED_JOB_CANCELED'))
    else if (input.action === 'stop') await stopAndWait()
    else if (input.action === 'configuration')
      connection
        .prepare("INSERT INTO settings(key,value) VALUES('retrieval',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(JSON.stringify({ authorityProbe: true }))
  }
  globalThis.fetch = async (resource, init) => {
    const url = new URL(typeof resource === 'string' ? resource : resource instanceof URL ? resource.href : resource.url),
      selected = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.pathname === endpoint
    if (selected) observation.endpointCalls++
    const response = await originalFetch(resource, init)
    if (selected) {
      observation.settledStatuses.push(response.status)
      if (input.action !== 'none' && input.boundary === 'settled') await applyBoundary()
    }
    return response
  }
  try {
    await withInstalledEmbeddingSession(
      async (session) => {
        const calls = observation.ownerCalls
        session.assertCurrent()
        observation.directOwnerCalls = observation.ownerCalls - calls
        if (input.action !== 'none' && input.boundary === 'before') await applyBoundary()
        if (input.operation === 'count') {
          const tokens = await session.count('Public synthetic authority-boundary sample.')
          observation.resultShape = { kind: 'tokens', known: tokens.state === 'known' }
        } else {
          const vectors = await session.embed(['Public synthetic authority-boundary sample.'])
          observation.resultShape = { kind: 'vectors', count: vectors.length, dimension: vectors[0]?.length ?? 0 }
        }
        observation.delivered = true
      },
      {
        signal: controller.signal,
        assertCurrent() {
          observation.ownerCalls++
          if (
            access.authorize(
              {
                rootRef: { vaultId: input.vaultId, entityType: 'note', entityId: input.noteId },
                purpose: 'local_embedding',
                sink: { type: 'local' }
              },
              policy
            ).decision !== 'allowed'
          )
            throw new Error('SOURCE_UNAUTHORIZED')
          if (jobConfigurationHash(connection) !== configuration) throw new Error('STALE_INPUT')
        }
      }
    )
  } catch (error) {
    observation.error = error instanceof Error ? error.message : 'UNKNOWN_ERROR'
  } finally {
    globalThis.fetch = originalFetch
    await stopAndWait()
    connection.prepare('UPDATE notes SET ai_excluded=0 WHERE id=?').run(input.noteId)
    if (beforeSettings)
      connection
        .prepare("INSERT INTO settings(key,value) VALUES('retrieval',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(beforeSettings.value)
    else connection.prepare("DELETE FROM settings WHERE key='retrieval'").run()
    closeDatabase()
  }
  return observation
}
