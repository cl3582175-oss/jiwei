import { expect, type ElectronApplication, type ElementHandle, type Locator, type Page, type TestInfo } from '@playwright/test'

type Input = {
  app: ElectronApplication
  page: Page
  info: TestInfo
  name: string
  surface: Locator
  boundary?: Locator
  /** Graph node details have a fixed production width. Do not override the
   * application's minimum native window size to claim an unsupported width. */
  workspaceWidth?: 560 | null
}

/** Opt-in additions to already-populated native Q7/Q8 paths. The older parsing
 * palette/theme/three-column matrix is separate evidence and is not rerun here.
 * No CSS, viewport emulation, body values, provider configuration or app data
 * are injected. Every focus check uses the actual public control and Tab order.
 */
export async function checkHealthIncrementalAccessibility({
  app,
  page,
  info,
  name,
  surface,
  boundary = page.getByTestId('knowledge-health-center'),
  workspaceWidth = 560
}: Input): Promise<void> {
  if (process.env.JIWEI_HEALTH_INCREMENTAL_A11Y !== '1') return
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('INCREMENTAL_A11Y_STATIC_NAME_REQUIRED')
  await expect(surface).toBeVisible()
  const original = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
      if (!window) throw new Error('INCREMENTAL_A11Y_NATIVE_WINDOW_REQUIRED')
      return { id: window.id, bounds: window.getBounds(), zoom: window.webContents.getZoomFactor() }
    }),
    appearance = await page.locator('html').evaluate((element) => ({
      palette: element.getAttribute('data-palette'),
      theme: element.getAttribute('data-theme')
    })),
    focused = await page.evaluateHandle(() => document.activeElement),
    settle = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    measurements: object[] = []
  const passiveTrace = await page.evaluateHandle(() => {
    const events: object[] = []
    let dropped = 0,
      lastFocused = document.activeElement
    const describe = (target: EventTarget | null) =>
        target instanceof HTMLElement
          ? {
              tag: target.tagName,
              role: target.getAttribute('role'),
              label: target.getAttribute('aria-label'),
              testId: target.getAttribute('data-testid'),
              slot: target.getAttribute('data-slot'),
              tabIndex: target.tabIndex,
              disabled: target.matches(':disabled,[aria-disabled=true]'),
              connected: target.isConnected
            }
          : null,
      record = (entry: object) => {
        if (events.length < 3000) events.push({ at: performance.now(), ...entry, active: describe(document.activeElement) })
        else dropped++
      },
      focus = (event: FocusEvent) => {
        record({ type: event.type, target: describe(event.target), relatedTarget: describe(event.relatedTarget) })
        if (event.type === 'focusin' && event.target instanceof HTMLElement) lastFocused = event.target
      },
      observer = new MutationObserver((records) => {
        for (const entry of records) {
          if (entry.type === 'attributes') {
            if (entry.target === lastFocused || (entry.target instanceof Element && !!lastFocused && entry.target.contains(lastFocused)))
              record({
                type: 'focused-ancestor-attribute',
                target: describe(entry.target),
                attribute: entry.attributeName,
                oldValue: entry.oldValue,
                newValue: (entry.target as Element).getAttribute(entry.attributeName!)
              })
          } else if (
            entry.removedNodes.length &&
            (document.activeElement === document.body ||
              Array.from(entry.removedNodes).some((node) => node === lastFocused || (!!lastFocused && node.contains(lastFocused))))
          )
            record({
              type: 'focus-relevant-child-removal',
              target: describe(entry.target),
              removed: Array.from(entry.removedNodes).map(describe),
              lastFocused: describe(lastFocused)
            })
        }
      }),
      stops = (['knowledge:invalidated', 'knowledgeHealth:changed', 'jobs:changed', 'sources:changed', 'notes:changed'] as const).map(
        (event) => window.jiweiEvents.on(event, () => record({ type: 'knowledge-notification', event }))
      )
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'inert'],
      attributeOldValue: true
    })
    document.addEventListener('focusin', focus, true)
    document.addEventListener('focusout', focus, true)
    return {
      finish() {
        observer.disconnect()
        stops.forEach((stop) => stop())
        document.removeEventListener('focusin', focus, true)
        document.removeEventListener('focusout', focus, true)
        return { events, dropped }
      }
    }
  })
  let actualWidth: number | null = null,
    passed = false,
    controlNodes: ElementHandle[] = []
  try {
    await app.evaluate(
      ({ BrowserWindow }, input) => {
        const window = BrowserWindow.fromId(input.id)
        if (!window) throw new Error('INCREMENTAL_A11Y_WINDOW_OWNER_CHANGED')
        window.webContents.setZoomFactor(1.25)
        window.setBounds({ width: input.width, height: 1100 })
      },
      { id: original.id, width: workspaceWidth === null ? 1000 : Math.round((workspaceWidth + 280) * 1.25) }
    )
    await settle()
    if (workspaceWidth !== null) {
      let nativeWidth = await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.getBounds().width, original.id)
      for (let attempt = 0; attempt < 8; attempt++) {
        const bounds = await boundary.boundingBox()
        if (!bounds) throw new Error('INCREMENTAL_A11Y_WORKSPACE_REQUIRED')
        actualWidth = bounds.width
        if (Math.abs(actualWidth - workspaceWidth) < 1) break
        nativeWidth += Math.round((workspaceWidth - actualWidth) * 1.25) || (actualWidth < workspaceWidth ? 1 : -1)
        await app.evaluate(
          ({ BrowserWindow }, input) => {
            const window = BrowserWindow.fromId(input.id)
            if (!window) throw new Error('INCREMENTAL_A11Y_WINDOW_OWNER_CHANGED')
            window.setBounds({ width: input.width, height: 1100 })
          },
          { id: original.id, width: nativeWidth }
        )
        await settle()
      }
      actualWidth = (await boundary.boundingBox())?.width ?? null
      measurements.push({ stage: 'native-resize', workspaceWidth, actualWidth })
      expect(actualWidth, `${name}: actual native workspace width`).not.toBeNull()
      expect(Math.abs(actualWidth! - workspaceWidth), `${name}: actual native workspace width`).toBeLessThan(1)
    }
    await expect(surface).toBeVisible()
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, devicePixelRatio })),
      bounds = await surface.boundingBox(),
      native = await app.evaluate(({ BrowserWindow }, id) => {
        const window = BrowserWindow.fromId(id)
        if (!window) throw new Error('INCREMENTAL_A11Y_WINDOW_OWNER_CHANGED')
        return { bounds: window.getBounds(), zoom: window.webContents.getZoomFactor(), minimumSize: window.getMinimumSize() }
      }, original.id)
    measurements.push({ stage: 'actual-surface', appearance, workspaceWidth, actualWidth, viewport, bounds, native })
    expect(native.zoom).toBe(1.25)
    if (!bounds) throw new Error('INCREMENTAL_A11Y_SURFACE_REQUIRED')
    expect(bounds.x, `${name}: surface left edge`).toBeGreaterThanOrEqual(-1)
    expect(bounds.x + bounds.width, `${name}: surface right edge`).toBeLessThanOrEqual(viewport.width + 1)
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
      `${name}: document horizontal overflow`
    ).toBeLessThanOrEqual(1)
    const controls = surface
      .locator('button,input:not([type=hidden]),textarea,select,summary,[contenteditable=true],[role=checkbox],[role=radio]')
      .filter({ visible: true })
    // Keep the actual DOM controls throughout the key sequence. Looking up the
    // selector again for each measurement can select a replacement after focus.
    controlNodes = await controls.elementHandles()
    const visibleN = controlNodes.length,
      tabStops = await page.evaluate(
        (elements) =>
          elements.map((element) => {
            const item = element as HTMLElement
            // A native radio group has one Tab stop. Its other choices are reached
            // with arrow keys, checked below, rather than separate Tab round trips.
            if (item instanceof HTMLInputElement && item.type === 'radio' && item.name && !item.checked) {
              if (
                Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]')).some(
                  (radio) => radio.name === item.name && radio.form === item.form && radio.checked && !radio.matches(':disabled')
                )
              )
                return false
            }
            return item.tabIndex >= 0 && !item.matches(':disabled,[aria-disabled=true]')
          }),
        controlNodes
      )
    let keyboardN = 0
    for (const [index, available] of tabStops.entries()) {
      const control = controls.nth(index)
      await expect(control, `${name}: named visible control ${index}`).toHaveAccessibleName(/\S/)
      if (!available) continue
      const focusTrace = await controlNodes[index].evaluateHandle((element) => {
        ;(element as HTMLElement).focus()
        const focusState = (control: Element) => ({
          focused: control === document.activeElement,
          disabled: control.matches(':disabled,[aria-disabled=true]'),
          documentFocused: document.hasFocus(),
          activeTag: document.activeElement?.tagName,
          activeLabel: document.activeElement?.getAttribute('aria-label'),
          activeRole: document.activeElement?.getAttribute('role'),
          activeTestId: document.activeElement?.getAttribute('data-testid'),
          activeSlot: document.activeElement?.getAttribute('data-slot'),
          activeTabIndex: (document.activeElement as HTMLElement | null)?.tabIndex,
          activeClass: document.activeElement?.getAttribute('class')
        })
        const events: object[] = [],
          describe = (target: EventTarget | null) => {
            if (!(target instanceof HTMLElement)) return null
            return {
              tag: target.tagName,
              label: target.getAttribute('aria-label'),
              role: target.getAttribute('role'),
              testId: target.getAttribute('data-testid'),
              slot: target.getAttribute('data-slot'),
              tabIndex: target.tabIndex,
              className: target.getAttribute('class')
            }
          },
          record = (event: FocusEvent | KeyboardEvent) => {
            if (events.length < 100)
              events.push({
                at: performance.now(),
                type: event.type,
                target: describe(event.target),
                active: describe(document.activeElement),
                ...(event instanceof FocusEvent ? { relatedTarget: describe(event.relatedTarget) } : {}),
                ...(event instanceof KeyboardEvent ? { key: event.key, shiftKey: event.shiftKey } : {})
              })
          },
          observer = new MutationObserver((records) => {
            for (const entry of records) {
              if (!(entry.target instanceof HTMLElement) || !(entry.target === element || entry.target.contains(element))) continue
              if (events.length < 100)
                events.push({
                  at: performance.now(),
                  type: 'authority-or-disabled-attribute',
                  target: describe(entry.target),
                  attribute: entry.attributeName,
                  oldValue: entry.oldValue,
                  newValue: entry.target.getAttribute(entry.attributeName!),
                  disabled: element.matches(':disabled,[aria-disabled=true]')
                })
            }
          })
        observer.observe(document.documentElement, {
          subtree: true,
          attributes: true,
          attributeFilter: ['disabled', 'aria-disabled', 'inert'],
          attributeOldValue: true
        })
        for (const type of ['focusin', 'focusout', 'keydown', 'keyup']) document.addEventListener(type, record as EventListener, true)
        const initial = focusState(element),
          settleControl = async (control: Element) => {
            // Focus can animate the background. Read both styles after their
            // finite transitions finish.
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
            await Promise.allSettled(
              control
                .getAnimations()
                .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
                .map((animation) => animation.finished)
            )
          }
        return {
          async leave() {
            const beforeReturn = focusState(element)
            await settleControl(element)
            return { initial, beforeReturn, unfocusedBackground: getComputedStyle(element).backgroundColor }
          },
          async finish(unfocusedBackground: string) {
            await settleControl(element)
            observer.disconnect()
            for (const type of ['focusin', 'focusout', 'keydown', 'keyup'])
              document.removeEventListener(type, record as EventListener, true)

            const item = element as HTMLElement,
              bounds = item.getBoundingClientRect(),
              style = getComputedStyle(item),
              clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
            for (let ancestor = item.parentElement; ancestor; ancestor = ancestor.parentElement) {
              const computed = getComputedStyle(ancestor),
                bounds = ancestor.getBoundingClientRect()
              if (/(auto|scroll|hidden|clip)/.test(computed.overflowX)) {
                clip.left = Math.max(clip.left, bounds.left)
                clip.right = Math.min(clip.right, bounds.right)
              }
              if (/(auto|scroll|hidden|clip)/.test(computed.overflowY)) {
                clip.top = Math.max(clip.top, bounds.top)
                clip.bottom = Math.min(clip.bottom, bounds.bottom)
              }
            }
            const visible = {
                left: Math.max(bounds.left, clip.left),
                right: Math.min(bounds.right, clip.right),
                top: Math.max(bounds.top, clip.top),
                bottom: Math.min(bounds.bottom, clip.bottom)
              },
              x = (visible.left + visible.right) / 2,
              height = visible.bottom - visible.top,
              hitTests = [0.15, 0.5, 0.85].map((ratio) => {
                const hit = document.elementFromPoint(x, visible.top + height * ratio)
                return !!hit && (hit === item || item.contains(hit))
              }),
              focusVisible = item.matches(':focus-visible')
            let radioGroup: { count: number; start: number } | null = null
            if (item instanceof HTMLInputElement && item.type === 'radio' && item.name && item.checked) {
              const group = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]')).filter(
                (radio) =>
                  radio.name === item.name && radio.form === item.form && !radio.matches(':disabled') && radio.getClientRects().length
              )
              radioGroup = { count: group.length, start: group.indexOf(item) }
            }
            return {
              afterReturn: focusState(element),
              connected: element.isConnected,
              focusTrace: events,
              radioGroup,
              observation: {
                tag: item.tagName,
                testId: item.getAttribute('data-testid'),
                bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
                visibleWidth: visible.right - visible.left,
                visibleHeight: height,
                hitTests,
                focusVisible,
                unfocusedBackground,
                focusedBackground: style.backgroundColor,
                focusIndicator:
                  (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) ||
                  style.boxShadow !== 'none' ||
                  (focusVisible && style.backgroundColor !== unfocusedBackground)
              }
            }
          }
        }
      })
      await page.keyboard.press('Shift+Tab')
      const { initial, beforeReturn, unfocusedBackground } = await focusTrace.evaluate((trace) => trace.leave())
      measurements.push({ stage: 'keyboard-start', index, ...initial })
      expect(initial.focused, `${name}: initial control focus ${index}`).toBe(true)
      await page.keyboard.press('Tab')
      const { observation, radioGroup, ...returned } = await focusTrace.evaluate(
        (trace, background) => trace.finish(background),
        unfocusedBackground
      )
      measurements.push({ stage: 'keyboard-return', index, beforeReturn, ...returned })
      await focusTrace.dispose()
      expect(returned.afterReturn.focused, `${name}: keyboard round trip ${index}`).toBe(true)
      expect(returned.connected, `${name}: keyboard round trip retains the control ${index}`).toBe(true)
      measurements.push({ index, ...observation })
      expect(observation.visibleWidth, `${name}: reachable control ${index}`).toBeGreaterThan(1)
      expect(observation.visibleHeight, `${name}: uncut focused control ${index}`).toBeGreaterThanOrEqual(observation.bounds.height - 1)
      expect(observation.hitTests, `${name}: focused control ${index} unobscured by footer or overlay`).toEqual([true, true, true])
      expect(observation.focusIndicator, `${name}: visible keyboard focus ${index}`).toBe(true)
      keyboardN++
      if (radioGroup && radioGroup.count > 1) {
        for (let step = 1; step <= radioGroup.count; step++) {
          await page.keyboard.press('ArrowRight')
          await expect
            .poll(() =>
              control.evaluate((element) => {
                const original = element as HTMLInputElement,
                  group = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]')).filter(
                    (radio) =>
                      radio.name === original.name &&
                      radio.form === original.form &&
                      !radio.matches(':disabled') &&
                      radio.getClientRects().length
                  ),
                  focused = document.activeElement as HTMLInputElement | null
                return focused?.checked ? group.indexOf(focused) : -1
              })
            )
            .toBe((radioGroup.start + step) % radioGroup.count)
        }
        await expect(control, `${name}: native radio group restores its original selection`).toBeChecked()
        await expect(control).toBeFocused()
        measurements.push({ stage: 'native-radio-arrow-cycle', index, choices: radioGroup.count, originalRestored: true })
      }
    }
    await expect(controls, `${name}: stable visible control count`).toHaveCount(visibleN)
    expect(
      await controls.evaluateAll((elements, originals) => elements.every((element, index) => element === originals[index]), controlNodes),
      `${name}: stable visible control identity`
    ).toBe(true)
    expect(visibleN, `${name}: actual visible controls`).toBeGreaterThan(0)
    expect(keyboardN, `${name}: actual keyboard controls`).toBeGreaterThan(0)
    measurements.push({ stage: 'complete', visibleN, keyboardN })
    passed = true
  } finally {
    try {
      if (!page.isClosed()) {
        await Promise.all(controlNodes.map((node) => node.dispose()))
        measurements.push({ stage: 'passive-focus-and-notifications', ...(await passiveTrace.evaluate((trace) => trace.finish())) })
        await passiveTrace.dispose()
        await app.evaluate(({ BrowserWindow }, input) => {
          const window = BrowserWindow.fromId(input.id)
          if (!window) throw new Error('INCREMENTAL_A11Y_WINDOW_OWNER_CHANGED')
          window.webContents.setZoomFactor(input.zoom)
          window.setBounds(input.bounds)
        }, original)
        await settle()
        await focused.evaluate((element) => {
          if (element instanceof HTMLElement && element.isConnected) element.focus({ preventScroll: true })
        })
        await focused.dispose()
      }
    } finally {
      await info.attach(`incremental-a11y-${name}`, {
        body: JSON.stringify({
          kind: 'native-new-panel-keyboard-and-bounds-engineering',
          passed,
          measurements,
          humanAccepted: false,
          screenReaderAccepted: false,
          systemDisplayScalingVerified: false
        }),
        contentType: 'application/json'
      })
    }
  }
}
