import { fork, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VaultReadReply, VaultReadRequest } from '../vaultReadProtocol'

export async function createForeignVaultReaderFixture(directory: string) {
  const { build } = await import('esbuild')
  const bundle = await build({
    entryPoints: ['src/worker/healthReader.ts'],
    outfile: join(directory, 'health-reader.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    metafile: true,
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    logLevel: 'silent'
  })
  const worker = join(directory, 'read-process.cjs')
  // Node IPC carries the same request, reply and close acknowledgment as the
  // Electron utility process, using the production entry point and reader.
  writeFileSync(
    worker,
    `process.parentPort = {
  once: (event, listener) => process.once(event, (data) => listener({ data })),
  postMessage: (data) => process.send(data)
}
require('./health-reader.cjs')
`
  )

  const live = new Set<ChildProcess>()
  let nextSample: { vaultId: string; observe(reply: VaultReadReply): void } | undefined

  async function afterSample<T>(vaultId: string, read: () => Promise<T>, intervene: () => void): Promise<T> {
    if (nextSample) throw new Error('Another reader sample is already awaited')
    let failure: { cause: unknown } | null = { cause: new Error(`The reader did not deliver a sample for ${vaultId}`) }
    nextSample = {
      vaultId,
      observe(reply) {
        try {
          if (!reply.ok) throw new Error(`Reader sample failed: ${reply.reasonCode}`)
          intervene()
          failure = null
        } catch (cause) {
          failure = { cause }
        }
      }
    }
    try {
      const result = await read()
      if (failure) throw failure.cause
      return result
    } finally {
      nextSample = undefined
    }
  }

  function forkReader() {
    const child = fork(worker, [], {
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'advanced'
    })
    const messages = new EventEmitter()
    let request: VaultReadRequest | undefined
    live.add(child)
    child.once('exit', () => live.delete(child))
    child.stderr?.on('data', (data) => process.stderr.write(data))
    child.on('message', (reply: VaultReadReply) => {
      // Intervene after the genuine sample and before Main can request its
      // verification. No timer or pre-existing signal can advance this gate.
      if (nextSample && request?.vaultId === nextSample.vaultId && !request.verifyStamp) {
        const sample = nextSample
        nextSample = undefined
        sample.observe(reply)
      }
      if (!child.killed) messages.emit('message', reply)
    })
    return {
      postMessage(value: VaultReadRequest | { close: true }) {
        if (!('close' in value)) request = value
        child.send(value)
      },
      kill: () => child.kill('SIGKILL'),
      on: (event: string, listener: (...args: unknown[]) => void) => (event === 'message' ? messages : child).on(event, listener)
    }
  }

  async function waitForIdle(): Promise<void> {
    while (live.size) await Promise.all([...live].map((child) => once(child, 'exit')))
  }

  return { fork: forkReader, afterSample, waitForIdle, live, imports: Object.keys(bundle.metafile!.inputs) }
}
