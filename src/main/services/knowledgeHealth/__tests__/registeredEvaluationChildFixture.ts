import type Database from 'better-sqlite3'
import { expect, vi } from 'vitest'
import { fork } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { evaluationDetail } from '../evaluationService'
import { readEvaluationBreakdown, readEvaluationCost } from '../evaluationService'
import { listEvaluationDefinitions } from '../evaluationService'
import { readHealthRegistry, registryDigest } from '../vaultRegistryRead'
import type { VaultReadReply, VaultReadRequest } from '../vaultReadProtocol'
import type { EvaluationCostSummary } from '@shared/ragEvaluationAnalysis'

/** Consumes an existing real Main-produced evaluation. Only the read core is
 * bundled into this disposable child; no application/out/compiled receipt is
 * created or changed here, and no generation/scorer/queue is invoked. */
export async function verifyRegisteredEvaluationChildFixture(input: {
  sourceConnection: Database.Database
  sourceDirectory: string
  vaultId: string
  actor: string
  evalRunId: string
  expectedCost: EvaluationCostSummary
  setCurrentConnection(connection: Database.Database): void
  setWorkerFork(fork: ((...args: unknown[]) => unknown) | null): void
}) {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-registered-evaluation-child-')),
    configFile = join(input.sourceDirectory, 'jiwei-config.json'),
    originalConfig = readFileSync(configFile, 'utf8'),
    worker = join(directory, 'reader.cjs'),
    currentId = `read-current-${uuidv7()}`,
    current = openKnowledgeConnection(join(directory, 'jiwei.db')),
    live = new Set<ReturnType<typeof fork>>()
  try {
    current.loadExtension(getLoadablePath())
    registerPayloadFunctions(current)
    current.pragma('foreign_keys=ON')
    migrate(drizzle(current), { migrationsFolder: 'resources/migrations' })
    current.prepare("INSERT INTO meta(key,value) VALUES('user_id',?)").run(input.actor)
    const bundled = await build({
      entryPoints: ['src/main/services/knowledgeHealth/vaultReadCore.ts'],
      outfile: join(directory, 'core.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      logLevel: 'silent',
      metafile: true
    })
    expect(
      Object.keys(bundled.metafile!.inputs).filter((file) =>
        /(?:\/db\/index\.ts$|\/ai\/(?:requestReadSession|embedding|model|evaluationChatControl)\.ts$|\/knowledgeHealth\/(?:evaluationExecution|evaluationScoring|evaluationDefinitions)\.ts$|\/services\/browser\/)/.test(
          file
        )
      )
    ).toEqual([])
    writeFileSync(
      worker,
      `const {readRegisteredVaultAsync}=require('./core.cjs');process.once('message',async request=>{try{const reply=await readRegisteredVaultAsync(request);process.once('message',ack=>{if(ack.close)process.exit(0)});process.send(reply)}catch{process.exit(2)}})`
    )
    const spawn = () => {
      const child = fork(worker, [], {
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        serialization: 'advanced'
      })
      live.add(child)
      child.once('exit', () => live.delete(child))
      child.stderr?.on('data', (data) => process.stderr.write(data))
      return child
    }
    input.setWorkerFork(() => {
      const child = spawn()
      return {
        postMessage: (request: import('node:child_process').Serializable) => child.send(request),
        kill: () => child.kill('SIGKILL'),
        on: child.on.bind(child)
      }
    })
    const config = JSON.parse(originalConfig)
    writeFileSync(
      configFile,
      JSON.stringify({
        ...config,
        dataDir: directory,
        vaults: [...config.vaults, { id: currentId, name: 'Actual independent current', path: directory }]
      })
    )
    input.setCurrentConnection(current)
    const before = input.sourceConnection.prepare('SELECT total_changes() n').get(),
      currentBefore = current.prepare('SELECT total_changes() n').get(),
      first = await evaluationDetail({ vaultId: input.vaultId, evalRunId: input.evalRunId, pageSize: 1 })
    expect(first, JSON.stringify(first)).toMatchObject({
      ok: true,
      data: {
        plan: { caseCount: 1 },
        matrix: { frozenN: 1 },
        metrics: null,
        reasonCode: 'EVALUATION_CONTROL_UNAVAILABLE',
        cells: { items: [{ executionAttempts: [expect.any(Object)], scoringAttempts: [expect.any(Object)] }] }
      }
    })
    const cost = await readEvaluationCost({ vaultId: input.vaultId, evalRunId: input.evalRunId })
    expect(cost, JSON.stringify(cost)).toEqual({
      ok: true,
      data: input.expectedCost
    })
    const breakdown = await readEvaluationBreakdown({ vaultId: input.vaultId, evalRunId: input.evalRunId })
    expect(breakdown, JSON.stringify(breakdown)).toMatchObject({
      ok: true,
      data: { items: [], total: { state: 'unknown', value: null, reasonCode: 'EVALUATION_CONTROL_UNAVAILABLE' } }
    })
    const definitions = await listEvaluationDefinitions({ vaultId: input.vaultId, pageSize: 1 })
    expect(definitions, JSON.stringify(definitions)).toMatchObject({
      ok: true,
      data: { items: [{ registration: { state: 'unconfigured', reasonCode: 'EVALUATION_PROTOCOL_UNAVAILABLE' } }] }
    })
    const request: VaultReadRequest = {
      configFile,
      registryDigest: registryDigest(readHealthRegistry(configFile)),
      vaultId: input.vaultId,
      filters: {},
      domain: {
        operation: 'evaluationDetail',
        input: { vaultId: input.vaultId, evalRunId: input.evalRunId, pageSize: 1 },
        actor: 'different-actual-actor',
        offset: 0
      }
    }
    const wrongActor = await new Promise<VaultReadReply>((resolve, reject) => {
      const child = spawn(),
        timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error('READ_TIMEOUT'))
        }, 5000)
      child.once('message', (reply) => {
        clearTimeout(timer)
        child.send({ close: true })
        resolve(reply as VaultReadReply)
      })
      child.once('exit', (code) => {
        if (code) {
          clearTimeout(timer)
          reject(new Error('READ_PROCESS_EXITED'))
        }
      })
      child.send(request)
    })
    expect(wrongActor).toMatchObject({ ok: false, reasonCode: 'RESTRICTED' })
    expect(input.sourceConnection.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(current.prepare('SELECT total_changes() n').get()).toEqual(currentBefore)
  } finally {
    input.setCurrentConnection(input.sourceConnection)
    writeFileSync(configFile, originalConfig)
    input.setWorkerFork(null)
    await vi.waitFor(() => expect(live.size).toBe(0))
    current.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
