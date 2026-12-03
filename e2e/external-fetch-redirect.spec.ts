import { test, expect, _electron as electron } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

test('real Electron public fetch validates each redirect without cookies, cross-site credentials, oversized bodies or canceled output', async () => {
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'jiwei-external-fetch-')),
    helper = join(directory, 'external-fetch.cjs'),
    bootstrap = join(directory, 'fetch-bootstrap.cjs'),
    requests: { url: string; method: string; cookie?: string; authorization?: string; body: string }[] = []
  mkdirSync(directory, { recursive: true })
  let origin = '',
    cacheCalls = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (data) => (body += data))
    req.on('end', () => {
      requests.push({ url: req.url!, method: req.method!, cookie: req.headers.cookie, authorization: req.headers.authorization, body })
      if (req.url === '/start' || req.url === '/blocked-start') {
        res
          .writeHead(303, {
            location: origin.replace('127.0.0.1', 'localhost') + (req.url === '/start' ? '/final' : '/blocked-final'),
            'Set-Cookie': 'poisoned=do-not-store'
          })
          .end()
        return
      }
      if (req.url === '/large') {
        res.writeHead(200, { 'Content-Length': '33' }).end('x'.repeat(33))
        return
      }
      if (req.url === '/stream-large') {
        res.writeHead(200)
        res.write('x'.repeat(33))
        res.end()
        return
      }
      if (req.url === '/not-modified') {
        res.writeHead(304, { ETag: 'controlled-revision' }).end()
        return
      }
      if (req.url === '/cached') {
        res.writeHead(200, { 'Cache-Control': 'public, max-age=3600' }).end('revision-' + ++cacheCalls)
        return
      }
      if (req.url === '/queue-first') {
        setTimeout(() => res.end('first'), 30)
        return
      }
      if (req.url === '/slow') {
        res.writeHead(200)
        res.write('partial')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ACTUAL_REDIRECT_ORIGINAL')
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  await build({
    stdin: { contents: "export { externalFetch } from './src/main/services/externalFetch'", resolveDir: process.cwd(), loader: 'ts' },
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  writeFileSync(
    bootstrap,
    `const {app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(directory)});app.whenReady().then(()=>{const win=new BrowserWindow({show:false});win.loadURL('data:text/html,<body>Public fetch regression</body>')})`
  )
  const app = await electron.launch({ args: [bootstrap] })
  let result: unknown
  try {
    result = await app.evaluate(
      async ({ session }, input) => {
        const { externalFetch } = process.getBuiltinModule('module').createRequire(input.helper)(
          input.helper
        ) as typeof import('../src/main/services/externalFetch')
        await session.defaultSession.cookies.set({ url: input.origin, name: 'private', value: 'SESSION_COOKIE_SENTINEL' })
        const visited: string[] = []
        const response = await externalFetch(input.origin + '/start', {
          method: 'POST',
          body: 'CONTROLLED_PUBLIC_QUERY',
          headers: { Authorization: 'Bearer CONTROLLED_INITIAL_ONLY' },
          minIntervalMs: 0,
          validateUrl: (url) => {
            visited.push(url)
          }
        })
        const denied: string[] = []
        const blocked = await externalFetch(input.origin + '/blocked-start', {
          minIntervalMs: 0,
          validateUrl: (url) => {
            denied.push(url)
            if (url.includes('/blocked-final')) throw new Error('CONTROLLED_BLOCKED')
          }
        }).then(
          () => false,
          (error) => String(error)
        )
        const oversized = await externalFetch(input.origin + '/large', { minIntervalMs: 0, maxBytes: 8 }).then(
          () => false,
          (error) => String(error)
        )
        const oversizedStream = await externalFetch(input.origin + '/stream-large', { minIntervalMs: 0, maxBytes: 8 }).then(
          () => false,
          (error) => String(error)
        )
        const notModified = await externalFetch(input.origin + '/not-modified', { minIntervalMs: 0 })
        const fresh = []
        for (let i = 0; i < 2; i++) fresh.push((await externalFetch(input.origin + '/cached', { minIntervalMs: 0 })).text)
        let revoked = false
        const first = externalFetch(input.origin + '/queue-first', { minIntervalMs: 0 }),
          queued = externalFetch(input.origin + '/queue-second', {
            minIntervalMs: 0,
            validateUrl: () => {
              if (revoked) throw new Error('CONTROLLED_REVOKED')
            }
          }).then(
            () => false,
            (error) => String(error)
          ),
          revocation = setTimeout(() => {
            revoked = true
          }, 10)
        await first
        const queuedResult = await queued
        clearTimeout(revocation)
        const controller = new AbortController(),
          timer = setTimeout(() => controller.abort(), 50)
        const canceled = await externalFetch(input.origin + '/slow', { minIntervalMs: 0, signal: controller.signal }).then(
          () => false,
          () => true
        )
        clearTimeout(timer)
        return {
          status: response.status,
          text: response.text,
          visited,
          denied,
          blocked,
          oversized,
          oversizedStream,
          notModified: { status: notModified.status, length: notModified.bytes.length },
          fresh,
          queuedResult,
          canceled,
          cookies: await session.defaultSession.cookies.get({ url: input.origin })
        }
      },
      { helper, origin }
    )
    expect(result).toMatchObject({
      status: 200,
      text: 'ACTUAL_REDIRECT_ORIGINAL',
      visited: [origin + '/start', origin.replace('127.0.0.1', 'localhost') + '/final'],
      blocked: expect.stringContaining('CONTROLLED_BLOCKED'),
      oversized: expect.stringContaining('Response too large'),
      oversizedStream: expect.stringContaining('Response too large'),
      notModified: { status: 304, length: 0 },
      fresh: ['revision-1', 'revision-2'],
      queuedResult: expect.stringContaining('CONTROLLED_REVOKED'),
      canceled: true
    })
    expect(requests.filter((r) => r.url === '/final')).toEqual([
      { url: '/final', method: 'GET', cookie: undefined, authorization: undefined, body: '' }
    ])
    expect(requests.find((r) => r.url === '/start')).toMatchObject({
      method: 'POST',
      body: 'CONTROLLED_PUBLIC_QUERY',
      authorization: 'Bearer CONTROLLED_INITIAL_ONLY'
    })
    expect(requests.every((r) => !r.cookie)).toBe(true)
    expect(requests.some((r) => r.url === '/blocked-final')).toBe(false)
    expect(requests.some((r) => r.url === '/queue-second')).toBe(false)
    expect((result as { cookies: { name: string }[] }).cookies.map((cookie) => cookie.name)).toEqual(['private'])
  } finally {
    writeFileSync(join(directory, 'fetch-observations.json'), JSON.stringify({ result, requests }, null, 2))
    await app.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
})
