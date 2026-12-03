export type HostBounds = { x: number; y: number; width: number; height: number }
export type HostSizeFit = { target: number; width: number; reached: boolean }

/** Native DIP bounds only. No viewport, page zoom or production minimum changes. */
export function boundedHostWindow(area: HostBounds, minimum: readonly [number, number], width: number, height = area.height): HostBounds {
  if (
    ![area.x, area.y, area.width, area.height, ...minimum, width, height].every(Number.isFinite) ||
    area.width < minimum[0] ||
    area.height < minimum[1]
  )
    throw new Error('HOST_LAYOUT_MINIMUM_UNAVAILABLE')
  const actualWidth = Math.max(minimum[0], Math.min(area.width, Math.round(width))),
    actualHeight = Math.max(minimum[1], Math.min(area.height, Math.round(height)))
  return {
    x: area.x + Math.floor((area.width - actualWidth) / 2),
    y: area.y + Math.floor((area.height - actualHeight) / 2),
    width: actualWidth,
    height: actualHeight
  }
}

/** Keep feasible original targets; if clamping duplicates them, measure three
 * actual host sizes and retain the unmet CSS targets as explicit metadata. */
export function hostLayoutCases(area: HostBounds, minimum: readonly [number, number], fits: readonly HostSizeFit[]) {
  if (fits.length !== 3) throw new Error('HOST_LAYOUT_THREE_CASES_REQUIRED')
  let bounds = fits.map((fit, index) => boundedHostWindow(area, minimum, index === 2 && !fit.reached ? area.width : fit.width))
  const distributed = bounds.some((value, index) => index > 0 && value.width <= bounds[index - 1].width)
  if (distributed)
    bounds = [minimum[0], Math.round((minimum[0] + area.width) / 2), area.width].map((width) => boundedHostWindow(area, minimum, width))
  if (new Set(bounds.map((value) => value.width)).size !== 3) throw new Error('HOST_LAYOUT_THREE_DISTINCT_WIDTHS_UNAVAILABLE')
  return fits.map((fit, index) => ({
    target: fit.target,
    bounds: bounds[index],
    sizing: distributed
      ? 'host-distributed'
      : fit.reached
        ? 'target-calibrated'
        : bounds[index].width === minimum[0]
          ? 'clamped_to_min'
          : bounds[index].width === area.width
            ? 'clamped_to_max'
            : 'host-available'
  }))
}
