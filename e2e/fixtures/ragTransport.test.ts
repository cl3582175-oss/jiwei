import { afterEach, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { streamText, stepCountIs, tool } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { z } from 'zod'
import { EVIDENCE_PROVIDERS, evidenceToolResults, writeEvidenceReply, rejectEvidenceContext } from './ragTransport'
import { contextLimitFromError } from '../../src/main/services/ai/modelContext'

// Verify the controlled server against actual native SDK streams. This fixture
// contract grants no application permission, calibrated budget or model quality.
let server: Server | undefined
afterEach(async () => {
  if (!server) return
  server.closeAllConnections()
  await new Promise<void>((done) => server!.close(() => done()))
  server = undefined
})
for (const provider of EVIDENCE_PROVIDERS) {
  it(`${provider.protocol} fixture completes a real SDK tool round and subsequent streamed text`, async () => {
    const requests: Record<string, unknown>[] = []
    server = createServer((request, response) => {
      let raw = ''
      request.on('data', (part) => (raw += part))
      request.on('end', () => {
        const input = JSON.parse(raw) as Record<string, unknown>
        requests.push(input)
        writeEvidenceReply(response, provider.protocol, input, request.url ?? '', {
          model: provider.model,
          ...(requests.length === 1
            ? { call: { id: 'fixture-read', name: 'source_read', arguments: { sourceId: 'fixture' } } }
            : { text: 'SDK_FIXTURE_COMPLETED' })
        })
      })
    })
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model =
        provider.protocol === 'openai'
          ? createOpenAICompatible({ name: 'fixture', baseURL: endpoint, apiKey: 'fixture-only' })(provider.model)
          : provider.protocol === 'anthropic'
            ? createAnthropic({ baseURL: endpoint, apiKey: 'fixture-only' })(provider.model)
            : createGoogleGenerativeAI({ baseURL: endpoint, apiKey: 'fixture-only' })(provider.model),
      executed: string[] = [],
      result = streamText({
        model,
        maxRetries: 0,
        prompt: 'Exercise the controlled SDK response fixture.',
        stopWhen: stepCountIs(3),
        tools: {
          source_read: tool({
            inputSchema: z.object({ sourceId: z.string() }),
            execute: async ({ sourceId }) => {
              executed.push(sourceId)
              return 'CONTROLLED_TOOL_RESULT'
            }
          })
        }
      })
    const errors: unknown[] = []
    for await (const part of result.fullStream) if (part.type === 'error') errors.push(part.error)
    expect(errors).toEqual([])
    expect(await result.text).toBe('SDK_FIXTURE_COMPLETED')
    expect(executed).toEqual(['fixture'])
    expect(requests).toHaveLength(2)
    expect(evidenceToolResults(provider.protocol, requests[1])).toEqual(['CONTROLLED_TOOL_RESULT'])
  })
  it(`${provider.protocol} fixture preserves an unknown native SDK completion instead of reporting stop`, async () => {
    server = createServer((request, response) => {
      let raw = ''
      request.on('data', (part) => (raw += part))
      request.on('end', () =>
        writeEvidenceReply(response, provider.protocol, JSON.parse(raw), request.url ?? '', {
          model: provider.model,
          text: 'PARTIAL_FIXTURE_OUTPUT',
          unknown: true
        })
      )
    })
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model =
        provider.protocol === 'openai'
          ? createOpenAICompatible({ name: 'fixture', baseURL: endpoint, apiKey: 'fixture-only' })(provider.model)
          : provider.protocol === 'anthropic'
            ? createAnthropic({ baseURL: endpoint, apiKey: 'fixture-only' })(provider.model)
            : createGoogleGenerativeAI({ baseURL: endpoint, apiKey: 'fixture-only' })(provider.model),
      result = streamText({ model, maxRetries: 0, prompt: 'Exercise unknown native completion.', onError() {} })
    const errors: unknown[] = []
    for await (const part of result.fullStream) if (part.type === 'error') errors.push(part.error)
    if (provider.protocol === 'openai') expect(errors).toMatchObject([{ name: 'AI_InvalidResponseDataError' }])
    else expect(errors).toEqual([])
    expect(await result.text).toBe('PARTIAL_FIXTURE_OUTPUT')
    expect(await result.finishReason).toBe(provider.protocol === 'openai' ? 'error' : 'other')
  })
  it(`${provider.protocol} context rejection reaches the existing production error parser through the native SDK`, async () => {
    let requests = 0
    server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        requests++
        rejectEvidenceContext(response, provider.protocol, 128000)
      })
    })
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model =
        provider.protocol === 'openai'
          ? createOpenAICompatible({ name: 'fixture', baseURL: endpoint, apiKey: 'fixture-only' })(provider.model)
          : provider.protocol === 'anthropic'
            ? createAnthropic({ baseURL: endpoint, apiKey: 'fixture-only' })(provider.model)
            : createGoogleGenerativeAI({ baseURL: endpoint, apiKey: 'fixture-only' })(provider.model),
      result = streamText({ model, maxRetries: 0, prompt: 'Exercise native context rejection.' }),
      errors: unknown[] = []
    for await (const part of result.fullStream) if (part.type === 'error') errors.push(part.error)
    expect(errors).toHaveLength(1)
    expect(contextLimitFromError(errors[0])).toBe(128000)
    expect(requests).toBe(1)
  })
}
