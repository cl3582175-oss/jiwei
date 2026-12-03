import { afterEach, beforeEach, expect, it } from 'vitest'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { UtilityProcess } from 'electron'
import {
  installHealthReaderCohort,
  inspectHealthReaderCohort,
  healthReaderCohortBootstrap,
  type ReaderCohortBinding
} from './knowledgeHealthReaderCohort'

let directory: string, binding: ReaderCohortBinding
const children: ReturnType<typeof fork>[] = []
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'real-node-reader-cohort-')))
  const mainEntry = join(directory, 'main.js'),
    modulePath = join(directory, 'healthReader.js')
  writeFileSync(mainEntry, '// frozen Main fixture, never executed\n')
  writeFileSync(
    modulePath,
    "const fs=require('node:fs'); const fd=fs.openSync(process.argv[2],'r'); process.send({pid:process.pid,ppid:process.ppid}); process.once('message',()=>{fs.closeSync(fd);process.exit(0)});\n"
  )
  binding = { journal: join(directory, 'cohort.jsonl'), sessionId: 'offline-selected-session', mainEntry, modulePath }
})
afterEach(async () => {
  for (const child of children.splice(0))
    if (child.exitCode === null) {
      const ended = once(child, 'exit')
      child.kill()
      await ended
    }
  rmSync(directory, { recursive: true, force: true })
})
function adapter(viaBootstrap = false) {
  const forwarded: unknown[][] = [],
    receivers: unknown[] = []
  const utilityProcess = {
    fork: function (this: unknown, ...args: unknown[]) {
      forwarded.push(args)
      receivers.push(this)
      const child = fork(String(args[0]), args[1] as string[], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
      children.push(child)
      return child as unknown as UtilityProcess
    }
  }
  if (viaBootstrap)
    runInNewContext(healthReaderCohortBootstrap(binding), {
      process,
      require: (name: string) => {
        expect(name).toBe('electron')
        return { utilityProcess }
      }
    })
  else installHealthReaderCohort({ utilityProcess } as unknown as Parameters<typeof installHealthReaderCohort>[0], binding)
  return { utilityProcess, forwarded, receivers }
}
async function start(value: ReturnType<typeof adapter>, serviceName = 'jiwei-health-reader', modulePath = binding.modulePath) {
  const file = join(directory, 'ordinary-source.txt')
  writeFileSync(file, 'only an owned ordinary file, no DB')
  const args = [file, 'SECRET_ARGUMENT_MUST_NOT_BE_RECORDED'],
    options = { serviceName, env: { SECRET_ENV: 'MUST_NOT_BE_RECORDED' } },
    child = value.utilityProcess.fork(modulePath, args, options) as unknown as ReturnType<typeof fork>
  await once(child, 'message')
  return { child, args, options }
}
async function stop(child: ReturnType<typeof fork>) {
  const ended = once(child, 'exit')
  child.send({ close: true })
  await ended
}

it('passes through the real child and args unchanged, records only selected actual spawn/exit metadata, and never records args/env', async () => {
  const value = adapter(true),
    { child, args, options } = await start(value),
    begin = process.hrtime.bigint().toString()
  expect(value.forwarded[0]).toEqual([binding.modulePath, args, options])
  expect(value.receivers[0]).toBe(value.utilityProcess)
  expect(children[0]).toBe(child)
  const live = inspectHealthReaderCohort(binding, process.pid, { startedNs: begin, endedNs: process.hrtime.bigint().toString() })
  expect(live.eligiblePids).toContain(child.pid)
  await stop(child)
  const raw = readFileSync(binding.journal, 'utf8')
  expect(raw).not.toMatch(/SECRET_ARGUMENT|SECRET_ENV|MUST_NOT_BE_RECORDED/)
  const rows = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(rows.filter((row) => row.event === 'spawn')[0].childPid).toBe(child.pid)
  expect(rows.filter((row) => row.event === 'exit')[0]).toMatchObject({ childPid: child.pid, exitCode: 0 })
  expect(healthReaderCohortBootstrap(binding)).not.toContain('SECRET_')
})

it('retains a genuine one-shot owner that exited between the handle window and later process sampling', async () => {
  const value = adapter(),
    { child } = await start(value),
    startedNs = process.hrtime.bigint().toString(),
    lsof = spawnSync('/usr/sbin/lsof', ['-F', 'pfan', '--', join(directory, 'ordinary-source.txt')], { encoding: 'utf8' }),
    endedNs = process.hrtime.bigint().toString()
  expect(lsof.status).toBe(0)
  expect(lsof.stdout).toContain('p' + child.pid + '\n')
  expect(lsof.stdout).toContain('ar\n')
  await stop(child)
  const later = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }),
    proof = inspectHealthReaderCohort(binding, process.pid, { startedNs, endedNs })
  expect(
    later.stdout
      .trim()
      .split('\n')
      .some((row) => Number(row.trim().split(/\s+/)[0]) === child.pid)
  ).toBe(false)
  expect(proof.eligiblePids).toContain(child.pid)
  expect(() => process.kill(child.pid!, 0)).toThrow()
  const future = process.hrtime.bigint().toString()
  expect(
    inspectHealthReaderCohort(binding, process.pid, { startedNs: future, endedNs: process.hrtime.bigint().toString() }).eligiblePids
  ).not.toContain(child.pid)
})

it('rejects unknown service, another owner/session, frozen module drift and rewritten journal prefixes', async () => {
  const value = adapter(),
    { child } = await start(value, 'unknown-service'),
    startedNs = process.hrtime.bigint().toString(),
    window = { startedNs, endedNs: process.hrtime.bigint().toString() }
  expect(inspectHealthReaderCohort(binding, process.pid, window).eligiblePids).not.toContain(child.pid)
  const otherModule = join(directory, 'unregistered-reader.js')
  writeFileSync(otherModule, readFileSync(binding.modulePath))
  const wrongModule = await start(value, 'jiwei-health-reader', otherModule),
    otherWindow = { startedNs: window.startedNs, endedNs: process.hrtime.bigint().toString() }
  expect(inspectHealthReaderCohort(binding, process.pid, otherWindow).eligiblePids).not.toContain(wrongModule.child.pid)
  await stop(wrongModule.child)
  expect(() => inspectHealthReaderCohort({ ...binding, sessionId: 'other-session' }, process.pid, window)).toThrow(
    'READER_COHORT_OWNER_INSTALLATION_REQUIRED'
  )
  expect(() => inspectHealthReaderCohort(binding, 999999999, window)).toThrow('READER_COHORT_OWNER_INSTALLATION_REQUIRED')
  await stop(child)
  writeFileSync(binding.modulePath, 'changed module')
  expect(() => inspectHealthReaderCohort(binding, process.pid, window)).toThrow('READER_COHORT_FROZEN_BUILD_CHANGED')
})

it('does not accept a child whose registration or lifetime cannot cover the sampled window', async () => {
  const value = adapter(),
    { child } = await start(value),
    now = process.hrtime.bigint().toString()
  inspectHealthReaderCohort(binding, process.pid, { startedNs: now, endedNs: process.hrtime.bigint().toString() })
  const raw = readFileSync(binding.journal, 'utf8')
  writeFileSync(binding.journal, raw.replace('jiwei-health-reader', 'tampered-service'))
  expect(() => inspectHealthReaderCohort(binding, process.pid, { startedNs: now, endedNs: process.hrtime.bigint().toString() })).toThrow(
    'READER_COHORT_JOURNAL_PREFIX_CHANGED'
  )
  await stop(child)
})
