import { getSqlite } from '../../db'
import type { OpenedRepresentationVault } from './representationStore'
import { RepresentationStore } from './representationStore'
import { freezeActiveManifestRebuild } from './activeManifestRebuild'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { jobConfigurationHash } from '../knowledgeHealth/jobInput'
import { StaleInputError } from '../knowledgeHealth/sourceInput'
import { getSettings } from '../settings'
import { enqueue } from '../jobs'
import { withInstalledLocalEpochAdmission, readInstalledLocalEpochAdmission } from '../knowledgeHealth/localEpochAdmission'
import { refreshStatus } from './embedding'
import { configureInstalledIngest, enqueueIngestBuilds } from './ingestIndex'
import { currentRepresentationVault } from './requestReader'

/** Rebuild through the serving index while keeping existing readers and rollback data. */
export async function reindexEmbedding(): Promise<void> {
  await refreshStatus(true)
  const opened = currentRepresentationVault(),
    rebuild = await requestActiveManifestRebuild(opened)
  if (rebuild.state === 'queued') return
  if (getSqlite() !== opened.connection || !opened.connection.open) throw new StaleInputError()
  await configureInstalledIngest(opened, { reprobeCloud: true, retrySwitch: true })
  if (getSqlite() !== opened.connection || !opened.connection.open) throw new StaleInputError()
  // Until a cloud space is admitted, existing revisions already have all
  // the lexical coverage this configuration can produce.
  enqueueIngestBuilds(undefined, { refresh: getSettings(opened.connection).ai.embedding.mode === 'local' })
}

/** The explicit settings reindex gesture is the only caller. Startup, query,
 * parser and preview paths continue to reject an unverified epoch. */
export async function requestActiveManifestRebuild(
  opened: OpenedRepresentationVault
): Promise<{ state: 'not_required' } | { state: 'queued'; jobId: string; targetEpochId: string }> {
  const db = opened.connection
  if (getSqlite() !== db) throw new StaleInputError()
  if (getSettings(db).ai.embedding.mode !== 'local') return { state: 'not_required' }
  const store = new RepresentationStore(opened),
    active = store.active()
  if (!active) return { state: 'not_required' }
  const base = store.getManifest(active.manifest)
  if (!base.embeddingProfileId || !base.compatibilityEpoch) return { state: 'not_required' }
  const modelMode = db
    .prepare("SELECT json_extract(profile,'$.model.mode') FROM embedding_profiles WHERE id=?")
    .pluck()
    .get(base.embeddingProfileId)
  if (modelMode !== 'local') return { state: 'not_required' }
  if (!base.roots.length) throw new StaleInputError()
  const latest = db
    .prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
    .get(base.embeddingProfileId) as { id: string } | undefined
  if (!latest) throw new StaleInputError()
  const access = createKnowledgeAccess(db, opened.vaultId),
    policyEpoch = access.policyStamp().epoch,
    configuration = jobConfigurationHash(db)
  const assertCurrent = () => {
    if (getSqlite() !== db || !db.open || access.policyStamp().epoch !== policyEpoch || jobConfigurationHash(db) !== configuration)
      throw new StaleInputError()
    const current = store.active()
    if (
      current?.manifest.id !== active.manifest.id ||
      current.sequence !== active.sequence ||
      store.getManifest(current.manifest).memberHash !== base.memberHash
    )
      throw new StaleInputError()
  }
  const admitted = await withInstalledLocalEpochAdmission(
    opened,
    {
      active: { manifestId: active.manifest.id, sequence: active.sequence, memberHash: base.memberHash },
      profileId: base.embeddingProfileId,
      baselineEpochId: base.compatibilityEpoch,
      latestEpochId: latest.id
    },
    { assertCurrent },
    (handle) => {
      const target = readInstalledLocalEpochAdmission(opened, handle),
        descriptor = freezeActiveManifestRebuild(opened, {
          profileId: target.space.profile.id,
          epochId: target.space.epochId,
          profileHash: target.profileHash
        })
      let afterCommit = () => {}
      const jobId = enqueue('index.rebuildActiveCandidate', descriptor, {
        dedupeKey: `rebuild-active:${active.manifest.id}:${active.sequence}:${target.space.epochId}`,
        afterCommit: (effect) => {
          afterCommit = effect
        }
      })
      return { receipt: { state: 'queued' as const, jobId, targetEpochId: target.space.epochId }, afterCommit }
    }
  )
  if (admitted.state === 'not_required') return admitted
  admitted.value.afterCommit()
  return admitted.value.receipt
}
