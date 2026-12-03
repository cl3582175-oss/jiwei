/** Mounted scroll-owner coordinator. Loading/layout scroll events cannot erase a saved position. */
export function createScrollRestoration(savedTop: number, capture: (top: number) => void) {
  let waiting = true
  let interacted = false
  return {
    interact(top: number) {
      interacted = true
      capture(top)
    },
    scrolled(top: number) {
      if (!waiting || interacted) capture(top)
    },
    ready(maximum: number): number | null {
      if (!waiting) return null
      waiting = false
      return interacted ? null : Math.max(0, Math.min(savedTop, maximum))
    }
  }
}
