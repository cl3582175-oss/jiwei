import { expect, it } from 'vitest'
import { aiTools, capabilities, parseArgs } from '../capabilities'

it('registers only explicit UI component operations with no AI/MCP exposure', () => {
  expect(capabilities).toHaveProperty('documentComponents')
  expect(Object.keys(capabilities.documentComponents)).toEqual(['status', 'install', 'cancel'])
  expect(aiTools().some((tool) => tool.name.startsWith('documentComponents_'))).toBe(false)
})

it('accepts fixed engines and an opaque job id, never a path, URL, destination or command', () => {
  expect(parseArgs(capabilities.documentComponents.status, [])).toEqual([])
  for (const engine of ['docling', 'native']) expect(parseArgs(capabilities.documentComponents.install, [engine])).toEqual([engine])
  for (const value of [
    '/private/prepared',
    'https://example.invalid/component',
    'sh -c install',
    { engine: 'docling', path: '/private/prepared' }
  ])
    expect(() => parseArgs(capabilities.documentComponents.install, [value])).toThrow()
  expect(() => parseArgs(capabilities.documentComponents.cancel, ['/private/prepared'])).toThrow()
  const jobId = '00000000-0000-4000-8000-000000000001'
  expect(parseArgs(capabilities.documentComponents.cancel, [jobId])).toEqual([jobId])
})
