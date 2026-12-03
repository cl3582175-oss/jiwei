import { describe, expect, it } from 'vitest'
import { capabilities, parseArgs } from '@shared/capabilities'

describe('local reranker settings capability', () => {
  it('offers a Main-owned opt-in without arbitrary paths or model-tool access', () => {
    const methods = capabilities.localCompute
    expect(methods).toHaveProperty('rerankerStatus')
    expect(methods).toHaveProperty('changeReranker')
    const change = Reflect.get(methods, 'changeReranker')
    expect(change.ai).toBeUndefined()
    expect(parseArgs(change, [{ kind: 'choose', sha256: 'a'.repeat(64) }])).toEqual([{ kind: 'choose', sha256: 'a'.repeat(64) }])
    expect(() => parseArgs(change, [{ kind: 'choose', sha256: 'a'.repeat(64), report: '/attacker-picked-report' }])).toThrow()
    expect(() => parseArgs(change, [{ kind: 'choose', sha256: 'short' }])).toThrow()
  })
})
