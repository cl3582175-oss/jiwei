import { useEffect, useState, useSyncExternalStore } from 'react'
import { preservesSavedRevision, type RepresentationView, type SourceRef } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { sourceKey } from './queries'

const release = (views: RepresentationView[]) => {
  for (const view of views) if (view.previewId) void window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId: view.previewId })
}

/** Exact immutable revisions share the native preview lease. Bodies stay in
 * this mounted reader, never query caches, session metadata or preferences. */
export function useGovernanceRevisions(source: SourceRef, revisionIds: readonly string[]) {
  const location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = JSON.stringify([location.vaultId, location.authorityGeneration, location.session.scope]),
    key = JSON.stringify([owner, sourceKey(source), revisionIds])
  const [state, setState] = useState<{ key: string; views: RepresentationView[]; loading: boolean; error: string | null }>({
    key,
    views: [],
    loading: true,
    error: null
  })
  useEffect(() => {
    const ids = [...revisionIds]
    let active = true,
      epoch = 0,
      live: RepresentationView[] = [],
      checking = false
    const currentOwner = () => {
      const snapshot = healthLocation.getSnapshot()
      return JSON.stringify([snapshot.vaultId, snapshot.authorityGeneration, snapshot.session.scope]) === owner
    }
    const clear = (error: string | null) => {
      epoch++
      release(live)
      live = []
      if (active) setState({ key, views: [], loading: false, error })
    }
    const invalidate = () => clear('STALE_INPUT')
    const off = (['knowledge:invalidated', 'sources:changed', 'notes:changed', 'segments:changed', 'recording:changed'] as const).map(
      (event) => window.jiweiEvents.on(event, invalidate)
    )
    off.push(
      window.jiweiEvents.on('knowledgeHealth:changed', (event) => {
        if (!preservesSavedRevision(event?.kind)) invalidate()
      })
    )
    const captured = epoch
    setState({ key, views: [], loading: true, error: null })
    if (source.vaultId !== location.vaultId || !ids.length || ids.length > 2) clear('WRONG_VAULT')
    else
      void Promise.allSettled(
        ids.map((revisionId) => window.jiwei.knowledgeHealth.loadRepresentation({ ref: source, revisionId, view: 'chunks' }))
      ).then((results) => {
        const views = results.flatMap((result) => (result.status === 'fulfilled' && result.value.ok ? [result.value.data] : []))
        if (!active || epoch !== captured || !currentOwner()) {
          release(views)
          return
        }
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected' || !result.value.ok) {
            release(views)
            setState({
              key,
              views: [],
              loading: false,
              error: result.status === 'fulfilled' && !result.value.ok ? result.value.error.code : 'INTERNAL'
            })
            return
          }
          const view = result.value.data
          if (
            view.state === 'restricted' ||
            view.identity.kind !== 'immutable_revision' ||
            view.identity.revisionId !== ids[index] ||
            view.revisionId !== ids[index] ||
            sourceKey(view.ref) !== sourceKey(source) ||
            !view.previewId ||
            !view.sourceIR ||
            sourceKey(view.sourceIR.rootRef) !== sourceKey(source) ||
            view.sourceIR.snapshotHash !== view.identity.snapshotHash
          ) {
            release(views)
            setState({ key, views: [], loading: false, error: view.state === 'restricted' ? 'RESTRICTED' : 'HISTORICAL_BODY_UNAVAILABLE' })
            return
          }
        }
        live = views
        setState({ key, views, loading: false, error: null })
      })
    const verify = async () => {
      if (!active || !live.length || checking) return
      checking = true
      const verifying = epoch
      try {
        const results = await Promise.all(
          live.map((view) => window.jiwei.knowledgeHealth.verifySourcePreview({ previewId: view.previewId! }))
        )
        if (active && verifying === epoch && (!currentOwner() || results.some((result) => !result.ok))) invalidate()
      } catch {
        if (active && verifying === epoch) invalidate()
      } finally {
        checking = false
      }
    }
    const timer = setInterval(() => void verify(), 3000)
    window.addEventListener('focus', verify)
    return () => {
      active = false
      epoch++
      release(live)
      live = []
      off.forEach((stop) => stop())
      clearInterval(timer)
      window.removeEventListener('focus', verify)
    }
    // The serialized request binds immutable identities and the authority owner.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return state.key === key ? state : { key, views: [], loading: true, error: null }
}
