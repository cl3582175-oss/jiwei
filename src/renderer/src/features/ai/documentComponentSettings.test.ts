import { beforeEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { DocumentComponentStatus } from '@shared/documentComponents'

const fixture = vi.hoisted(() => ({
  status: null as DocumentComponentStatus | null,
  options: null as Record<string, unknown> | null,
  install: vi.fn(),
  cancel: vi.fn(),
  refresh: vi.fn()
}))
vi.mock('@/lib/utils', () => ({
  api: { documentComponents: { status: vi.fn(), install: fixture.install, cancel: fixture.cancel } },
  formatBytes: (bytes: number) => `${bytes} B`,
  cn: (...values: unknown[]) => values.filter((v) => typeof v === 'string').join(' ')
}))
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    fixture.options = options
    return { data: fixture.status, error: null, isPending: false, isFetching: false }
  },
  useQueryClient: () => ({ invalidateQueries: fixture.refresh })
}))
vi.mock('react-i18next', async () => {
  const { documentComponentEn } = await import('./documentComponentMessages')
  return {
    useTranslation: () => ({
      t: (key: string, values?: Record<string, string>) => {
        let value: unknown = documentComponentEn
        for (const part of key.replace(/^documentComponents\./, '').split('.')) value = (value as Record<string, unknown>)[part]
        return String(value).replace(/\{\{(\w+)\}\}/g, (_match, name) => values?.[name] ?? '')
      }
    })
  }
})
import { DocumentComponentSettings } from './DocumentComponentSettings'

beforeEach(() => {
  vi.clearAllMocks()
  fixture.status = {
    admissionScope: 'reviewed-local-host-component-only',
    distribution: 'not-signed-or-platform-qualified',
    components: ['docling', 'native'].map((engine) => ({
      engine: engine as 'docling' | 'native',
      profileId: `${engine}-pinned-profile`,
      bytes: 1,
      state: 'missing',
      reasonCode: 'RESOURCE_MISSING',
      installAllowed: true,
      installBlockedReason: null,
      job: null
    }))
  }
})

it('renders both fixed component choices without starting installation, reindexing or idle polling', () => {
  const html = renderToStaticMarkup(createElement(DocumentComponentSettings))
  expect(html).toContain('Choose a folder and install Document recognition and structure')
  expect(html).toContain('Choose a folder and install Native document formats')
  expect(html).toContain('same disk volume')
  expect(html).toContain('not establish parsing quality')
  expect(fixture.options).toMatchObject({ refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false })
  expect(fixture.options).not.toHaveProperty('refetchInterval')
  expect(fixture.install).not.toHaveBeenCalled()
  expect(fixture.cancel).not.toHaveBeenCalled()
  expect(fixture.refresh).not.toHaveBeenCalled()
})

it('shows actual verified availability separately from a canceled job and distribution qualification', () => {
  const component = fixture.status!.components[0]
  component.state = 'available'
  component.reasonCode = null
  component.installAllowed = false
  component.installBlockedReason = 'RESOURCE_ALREADY_INSTALLED'
  component.job = { id: 'opaque-job', status: 'canceled', reasonCode: 'COMPONENT_CANCELED' }
  const html = renderToStaticMarkup(createElement(DocumentComponentSettings))
  expect(html).toContain('Verified on this host; available')
  expect(html).toContain('Latest installation task: Task canceled')
  expect(html).toContain('folder verification result determines actual availability')
  expect(html).toContain('Distribution signing and other platforms are unqualified')
})
