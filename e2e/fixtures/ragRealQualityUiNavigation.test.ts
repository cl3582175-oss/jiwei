import { expect, it } from 'vitest'
import type { Locator, Page } from '@playwright/test'
import { createSettingsTransition } from '../../src/renderer/src/lib/settingsTransition'
import { openRealQualityHealthTab, selectRealQualityUiOption, RealQualityUiError } from './realQualityUi'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}

// This controlled Page surface exercises fixture ordering against the real
// production transition owner. It is not an App or product-acceptance test.
function surface(options: { detail?: boolean; guarded?: boolean; flush?: () => Promise<void>; ignoreTab?: boolean } = {}) {
  const transition = createSettingsTransition(),
    calls: string[] = []
  const state = {
    settings: true,
    center: true,
    detail: options.detail ?? false,
    tab: '解析与切片',
    chooser: true,
    manifest: 'existing-target',
    option: 'old',
    optionMounted: true,
    inputReads: 0
  }
  if (options.guarded)
    transition.register('saved-durable-draft', {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => false,
      needsLeaveDecision: () => true,
      flush:
        options.flush ??
        (async () => {
          calls.push('saved-draft')
        })
    })
  const request = (key: string, commit: () => void) => {
    void transition.request(key, commit)
  }
  class Control {
    constructor(readonly key: string) {}
    getByTestId(id: string) {
      return new Control(id)
    }
    locator(selector: string) {
      return new Control(selector)
    }
    getByRole(role: string, input: { name?: string | RegExp; exact?: boolean } = {}) {
      if (role === 'alert') return new Control('decision-alert')
      if (role === 'tab') return new Control(input.name === '知识库健康中心' ? 'health-navigation' : 'tab:' + input.name)
      if (role === 'button') {
        if (input.name === '关闭详情') return new Control('close-detail')
        if (input.name === '保留草稿并离开') return new Control('keep')
        return new Control('open-settings')
      }
      throw new Error('Unexpected controlled role: ' + role)
    }
    async isVisible() {
      if (this.key === 'settings-dialog') return state.settings
      if (this.key === 'knowledge-health-center') return state.center
      if (this.key === 'health-source-detail') return state.detail
      if (this.key === 'health-leave-decision') return transition.getSnapshot().manualDecision
      if (this.key === 'settings-leave-error') return !!transition.getSnapshot().error && !transition.getSnapshot().manualDecision
      throw new Error('Unexpected controlled visibility: ' + this.key)
    }
    async getAttribute(name: string) {
      if (this.key === 'knowledge-health-center' && name === 'data-location-save-state')
        return transition.getSnapshot().pending ? 'saving' : 'saved'
      if (this.key.startsWith('tab:') && name === 'aria-selected') return String(state.tab === this.key.slice(4))
      throw new Error('Unexpected controlled attribute: ' + this.key + '/' + name)
    }
    async allTextContents() {
      if (this.key !== 'decision-alert') throw new Error('Unexpected controlled text')
      const error = transition.getSnapshot().error
      return error ? [error instanceof Error ? error.message : String(error)] : []
    }
    async click(input?: unknown) {
      if (input !== undefined) throw new Error('Interaction override is forbidden')
      calls.push(this.key)
      if (this.key === 'keep') void transition.retainManualDraft()
      else if (this.key === 'close-detail')
        request('close-detail', () => {
          state.detail = false
        })
      else if (this.key === 'open-settings')
        request('settings', () => {
          state.settings = true
        })
      else if (this.key === 'health-navigation')
        request('health', () => {
          state.center = true
        })
      else if (this.key.startsWith('tab:')) {
        if (state.detail) throw new Error('Background tab is inaccessible behind the modal')
        request('tab', () => {
          if (!options.ignoreTab) state.tab = this.key.slice(4)
        })
      } else throw new Error('Unexpected controlled click: ' + this.key)
      await Promise.resolve()
    }
    async inputValue() {
      state.inputReads++
      if (!state.optionMounted) throw new Error('The manifest select was correctly unmounted')
      return state.option
    }
    async selectOption(value: string) {
      calls.push('select:' + value)
      request('option:' + value, () => {
        state.option = value
      })
      await Promise.resolve()
    }
  }
  const page = {
    getByTestId: (id: string) => new Control(id),
    evaluate: async () => ({
      selectedTabs: [state.tab],
      saveState: transition.getSnapshot().pending ? 'saving' : 'saved',
      sourceDetailOpen: state.detail,
      leaveDecisionOpen: transition.getSnapshot().manualDecision
    }),
    waitForTimeout: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  } as unknown as Page
  return { page, state, calls, transition, option: new Control('option') as unknown as Locator }
}

it('normally closes a restored source detail before selecting the real target tab', async () => {
  const ui = surface({ detail: true })
  await openRealQualityHealthTab(ui.page, '质量评测', 1000)
  expect(ui.state).toMatchObject({ detail: false, tab: '质量评测' })
  expect(ui.calls.indexOf('close-detail')).toBeLessThan(ui.calls.indexOf('tab:质量评测'))
  expect(ui.calls).not.toContain('keep')
})

it('keeps a saved durable draft once and waits for the real save before allowing the next UI action', async () => {
  const saving = deferred(),
    ui = surface({ guarded: true, flush: () => saving.promise })
  let allowed = false
  const pending = openRealQualityHealthTab(ui.page, '质量评测', 1000).then(() => {
    allowed = true
  })
  await expect.poll(() => ui.calls.filter((value) => value === 'keep').length).toBe(1)
  expect(allowed).toBe(false)
  expect(ui.state.tab).toBe('解析与切片')
  saving.resolve()
  await pending
  expect(ui.state.tab).toBe('质量评测')
  expect(ui.calls.filter((value) => value === 'keep')).toHaveLength(1)
})

it('stops on retention failure without a second keep or a discard', async () => {
  const ui = surface({
    guarded: true,
    flush: async () => {
      throw new Error('MAIN_RETENTION_FAILED')
    }
  })
  await expect(openRealQualityHealthTab(ui.page, '知识治理', 1000)).rejects.toMatchObject({ reasonCode: 'UI_NAVIGATION_SAVE_FAILED' })
  expect(ui.state.tab).toBe('解析与切片')
  expect(ui.calls.filter((value) => value === 'keep')).toHaveLength(1)
  expect(ui.calls).not.toContain('discard')
})

it('does not treat a completed click and a saved old location as target-tab readiness', async () => {
  const ui = surface({ ignoreTab: true })
  await expect(openRealQualityHealthTab(ui.page, '质量评测', 1)).rejects.toBeInstanceOf(RealQualityUiError)
  expect(ui.state.tab).toBe('解析与切片')
})

it('waits for an actual source or revision value after the guarded selection is retained', async () => {
  const saving = deferred(),
    ui = surface({ guarded: true, flush: () => saving.promise })
  const pending = selectRealQualityUiOption(ui.page, ui.option, 'new-revision', { step: 'revision', timeoutMs: 1000 })
  await expect.poll(() => ui.calls.filter((value) => value === 'keep').length).toBe(1)
  expect(ui.state.option).toBe('old')
  saving.resolve()
  await pending
  expect(ui.state.option).toBe('new-revision')
})

it('defers manifest readiness until its chooser closes and never reads the unmounted select', async () => {
  const saving = deferred(),
    ui = surface({ guarded: true, flush: () => saving.promise })
  ui.option.selectOption = async () => {
    ui.calls.push('select:existing-target')
    void ui.transition.request('manifest', () => {
      ui.state.optionMounted = false
      ui.state.chooser = false
    })
    await Promise.resolve()
    return []
  }
  let allowed = false
  const pending = selectRealQualityUiOption(ui.page, ui.option, 'existing-target', {
    step: 'manifest',
    timeoutMs: 1000,
    ready: async () => !ui.state.chooser && ui.state.manifest === 'existing-target'
  }).then(() => {
    allowed = true
  })
  await expect.poll(() => ui.calls.filter((value) => value === 'keep').length).toBe(1)
  expect(allowed).toBe(false)
  saving.resolve()
  await pending
  expect(ui.state.inputReads).toBe(0)
})
