import { expect, it } from 'vitest'
import { boundedHostWindow, hostLayoutCases } from './knowledgeHealthHostLayout'

const area = { x: 0, y: 24, width: 1470, height: 956 },
  minimum = [1000, 640] as const

it('clamps native bounds to the real work area while retaining the production minimum', () => {
  expect(boundedHostWindow(area, minimum, 2200, 1100)).toEqual(area)
  const narrow = boundedHostWindow(area, minimum, 560)
  expect(narrow).toEqual({ x: 235, y: 24, width: 1000, height: 956 })
  expect(narrow.x + narrow.width).toBeLessThanOrEqual(area.x + area.width)
  expect(narrow.y + narrow.height).toBeLessThanOrEqual(area.y + area.height)
})

it('refuses a work area that cannot contain the unchanged production minimum', () => {
  expect(() => boundedHostWindow({ ...area, width: 999 }, minimum, 999)).toThrow('HOST_LAYOUT_MINIMUM_UNAVAILABLE')
  expect(() => boundedHostWindow({ ...area, height: 639 }, minimum, 1000)).toThrow('HOST_LAYOUT_MINIMUM_UNAVAILABLE')
})

it('replaces duplicate clamped targets with three distinct real native widths without claiming the CSS targets', () => {
  const cases = hostLayoutCases(
    area,
    minimum,
    [560, 800, 1120].map((target) => ({ target, width: 1470, reached: false }))
  )
  expect(cases.map((value) => value.bounds.width)).toEqual([1000, 1235, 1470])
  expect(cases.map((value) => value.target)).toEqual([560, 800, 1120])
  expect(cases.every((value) => value.sizing === 'host-distributed')).toBe(true)
})
