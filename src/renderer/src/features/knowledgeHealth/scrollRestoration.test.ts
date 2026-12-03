import { expect, it, vi } from 'vitest'
import { createScrollRestoration } from './scrollRestoration'
it('ignores loading/clamp events, restores once when content exists and records later user scrolling', () => {
  const capture = vi.fn()
  const scroll = createScrollRestoration(830, capture)
  scroll.scrolled(0)
  expect(capture).not.toHaveBeenCalled()
  expect(scroll.ready(1200)).toBe(830)
  expect(scroll.ready(1400)).toBeNull()
  scroll.scrolled(915)
  expect(capture).toHaveBeenLastCalledWith(915)
})
it('never replaces a newer user action with a late restoration and bounds changed viewport geometry', () => {
  const capture = vi.fn()
  const scroll = createScrollRestoration(830, capture)
  scroll.interact(0)
  scroll.scrolled(120)
  expect(scroll.ready(1200)).toBeNull()
  expect(capture).toHaveBeenLastCalledWith(120)
  expect(createScrollRestoration(830, capture).ready(400)).toBe(400)
})
