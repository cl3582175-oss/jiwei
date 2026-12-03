import { useLayoutEffect, useRef } from 'react'
import { healthLocation } from './location'
import { createScrollRestoration } from './scrollRestoration'

/** The callback-ref node is reactive: child layout effects can run before the parent's ref attaches.
 * A stable ref object would miss that attachment and leave a returning list without a coordinator. */
export function useOverviewScroll(element: HTMLDivElement | null, key: string, ready: boolean) {
  const coordinator = useRef<ReturnType<typeof createScrollRestoration> | null>(null)
  useLayoutEffect(() => {
    if (!element) return
    const saved = healthLocation.getSnapshot().session.scroll
    const state = createScrollRestoration(saved?.key === key ? saved.top : 0, (top) => healthLocation.captureScroll(key, top))
    coordinator.current = state
    if (!saved || saved.key !== key) element.scrollTop = 0
    const scroll = () => state.scrolled(element.scrollTop)
    const interact = () => state.interact(element.scrollTop)
    element.addEventListener('scroll', scroll)
    element.addEventListener('wheel', interact, { passive: true })
    element.addEventListener('touchstart', interact, { passive: true })
    element.addEventListener('pointerdown', interact)
    element.addEventListener('keydown', interact)
    return () => {
      // Events already capture user movement; unmount/layout zero must not replace it.
      element.removeEventListener('scroll', scroll)
      element.removeEventListener('wheel', interact)
      element.removeEventListener('touchstart', interact)
      element.removeEventListener('pointerdown', interact)
      element.removeEventListener('keydown', interact)
      coordinator.current = null
    }
  }, [element, key])
  useLayoutEffect(() => {
    if (!ready || !element) return
    const top = coordinator.current?.ready(element.scrollHeight - element.clientHeight)
    if (top !== undefined && top !== null) {
      element.scrollTop = top
      healthLocation.captureScroll(key, element.scrollTop)
    }
  }, [element, key, ready])
}
