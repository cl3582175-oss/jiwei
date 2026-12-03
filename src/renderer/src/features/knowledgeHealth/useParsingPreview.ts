import { useCallback, useEffect, useRef, useState } from 'react'
import type { RepresentationView, SourceRef, SourceTargetResult } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import { sourceKey } from './queries'

/** Temporary controlled source session. Closing or losing authority releases
 * its original URL and clears its bodies before accepting another response. */
export function useParsingPreview(source: SourceRef, revisionId: string, onInvalidated: () => void) {
  const [view, setView] = useState<RepresentationView | null>(null),
    [target, setTarget] = useState<SourceTargetResult | null>(null),
    [error, setError] = useState<string | null>(null),
    [loading, setLoading] = useState(true)
  const live = useRef<RepresentationView | null>(null),
    generation = useRef(0),
    intent = useRef(0),
    key = sourceKey(source)
  const clear = useCallback(() => {
    generation.current++
    intent.current++
    if (live.current?.previewId) void window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId: live.current.previewId })
    live.current = null
    setView(null)
    setTarget(null)
  }, [])
  useEffect(() => {
    clear()
    setLoading(true)
    setError(null)
    const captured = generation.current
    void window.jiwei.knowledgeHealth
      .loadRepresentation({ ref: source, revisionId, view: 'original' })
      .then((result) => {
        if (captured !== generation.current) {
          if (result.ok && result.data.previewId)
            void window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId: result.data.previewId })
          return
        }
        setLoading(false)
        if (!result.ok) {
          setError(result.error.code)
          return
        }
        live.current = result.data
        setView(result.data)
      })
      .catch(() => {
        if (captured === generation.current) {
          setLoading(false)
          setError('INTERNAL')
        }
      })
    return clear
    // The canonical source key owns this session, not object recreation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revisionId, clear])
  useEffect(() => {
    const invalidate = () => {
      clear()
      setLoading(false)
      setError('STALE_INPUT')
      onInvalidated()
    }
    let checking = false
    const verify = async () => {
      const current = live.current,
        captured = generation.current
      if (!current?.previewId || checking) return
      checking = true
      try {
        const result = await window.jiwei.knowledgeHealth.verifySourcePreview({ previewId: current.previewId })
        if (captured !== generation.current || result.ok) return
        if (result.error.code !== 'STALE_INPUT') {
          invalidate()
          return
        }
        // Main may retire a reader after an unrelated note/diagnostic event.
        // Clear its displayed body, then reacquire human read authority and
        // prove this exact revision still represents the current
        // original before restoring the view. Working intent is never itself
        // a read grant, and a real authority event cancels this recovery.
        setView(null)
        setTarget(null)
        const proveCurrentRevision = async () => {
          let cursor: string | undefined
          const seen = new Set<string>()
          do {
            if (captured !== generation.current) return false
            const workspace = await window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref: source, pageSize: 100, cursor })
            if (!workspace.ok) return false
            const revision = workspace.data.revisions.items.find((revision) => revision.revisionId === revisionId)
            if (revision) return revision.current
            const next = workspace.data.revisions.nextCursor
            if (next && seen.has(next)) return false
            if (next) seen.add(next)
            cursor = next ?? undefined
          } while (cursor)
          return false
        }
        const results = await Promise.allSettled([
          window.jiwei.knowledgeHealth.loadRepresentation({ ref: source, revisionId, view: 'original' }),
          proveCurrentRevision()
        ])
        const fresh = results[0].status === 'fulfilled' ? results[0].value : null,
          isCurrent = results[1].status === 'fulfilled' && results[1].value,
          freshIdentity = fresh?.ok ? fresh.data.identity : null,
          currentIdentity = current.identity
        // Main keeps verified original-file bytes labeled captured_current.
        // Reacquiring the same source/revision/hash refreshes that read lease;
        // it does not certify those bytes as an immutable historical original.
        const valid =
          fresh?.ok &&
          isCurrent &&
          sourceKey(fresh.data.ref) === key &&
          sourceKey(current.ref) === key &&
          fresh.data.revisionId === revisionId &&
          current.revisionId === revisionId &&
          freshIdentity &&
          freshIdentity.kind !== 'unavailable' &&
          currentIdentity.kind !== 'unavailable' &&
          freshIdentity.kind === currentIdentity.kind &&
          freshIdentity.snapshotHash === currentIdentity.snapshotHash &&
          (freshIdentity.kind !== 'immutable_revision' || freshIdentity.revisionId === revisionId) &&
          (currentIdentity.kind !== 'immutable_revision' || currentIdentity.revisionId === revisionId)
        if (captured !== generation.current || !valid) {
          if (fresh?.ok && fresh.data.previewId) void window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId: fresh.data.previewId })
          if (captured === generation.current) invalidate()
          return
        }
        if (fresh?.ok) {
          live.current = fresh.data
          setView(fresh.data)
        }
      } catch {
        if (captured === generation.current) invalidate()
      } finally {
        checking = false
      }
    }
    const off = [
      window.jiweiEvents.on('knowledge:invalidated', invalidate),
      window.jiweiEvents.on('sources:changed', verify),
      window.jiweiEvents.on('notes:changed', verify)
    ]
    const timer = setInterval(() => void verify(), 3000)
    window.addEventListener('focus', verify)
    return () => {
      off.forEach((close) => close())
      clearInterval(timer)
      window.removeEventListener('focus', verify)
    }
    // The canonical key binds the same source across object recreation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clear, onInvalidated, key, revisionId])
  const locate = async (span: SourceSpanRef) => {
    const current = live.current,
      captured = generation.current,
      selected = ++intent.current
    if (!current?.previewId) return
    const result = await window.jiwei.knowledgeHealth.resolveLocation({
      ref: source,
      revisionId,
      location: span.location,
      previewId: current.previewId
    })
    if (captured !== generation.current || selected !== intent.current) return
    if (result.ok) setTarget(result.data)
    else setError(result.error.code)
  }
  return { view, target, error, loading, locate, fail: useCallback((reason: string) => setError(reason), []) }
}
