import { useEffect, useRef, useState } from 'react'
import { queryOptions } from '@tanstack/react-query'
import type { HealthResult } from '@shared/knowledgeHealth'
import { healthRequest } from './queries'

export function parsingQuery<T>(vaultId: string, key: unknown[], read: () => Promise<HealthResult<T>>) {
  return queryOptions({
    queryKey: ['knowledgeHealth', vaultId, 'parsing', ...key],
    queryFn: ({ signal }) => healthRequest(signal, read),
    gcTime: 0,
    staleTime: 0,
    retry: false
  })
}

/** A source/route owner cancels late IPC outcomes; only main can authorize writes. */
export function useParsingAction() {
  const live = useRef(true)
  const operation = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null)
  useEffect(() => {
    live.current = true
    const stop = window.jiweiEvents.on('knowledge:invalidated', () => {
      operation.current?.abort()
      operation.current = null
      setBusy(false)
      setError(null)
    })
    return () => {
      live.current = false
      operation.current?.abort()
      stop()
    }
  }, [])
  const run = async <T>(read: () => Promise<HealthResult<T>>): Promise<T | undefined> => {
    if (!live.current || (operation.current && !operation.current.signal.aborted)) return
    const controller = new AbortController()
    operation.current = controller
    setBusy(true)
    setError(null)
    try {
      return await healthRequest(controller.signal, read)
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'INTERNAL')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setBusy(false)
      }
    }
  }
  return { busy, error, run }
}
