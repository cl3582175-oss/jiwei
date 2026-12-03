import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, chmodSync, existsSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { spawn as spawnNode, type ChildProcess } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import type { ElectronApplication } from '@playwright/test'
import { prepareIndependentJudgeInput } from '../../src/main/services/knowledgeHealth/judgeInput'
import {
  realQualityNetworkBootstrap,
  readRealQualityNetworkStable,
  type RealQualityNetworkInput,
  type RealQualityNetworkController,
  type RealQualityNetworkState
} from './realQualityNetwork'

const directories: string[] = [],
  cleanup: (() => void)[] = [],
  model = 'selected-model',
  endpoint = 'https://selected-provider.invalid/v1',
  sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex'),
  judge = prepareIndependentJudgeInput({
    caseId: '',
    question: '',
    previousQuestion: null,
    answer: '',
    expectedAnswer: '',
    gold: [],
    rubric: { version: '', criteria: [] },
    citations: [],
    references: [],
    bindings: {}
  })
afterEach(() => {
  for (const close of cleanup.splice(0)) {
    try {
      close()
    } catch {
      /* Hostile-journal tests intentionally poison the boundary. */
    }
  }
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})
const body = (judge = false) =>
  JSON.stringify({
    model,
    messages: [
      { role: 'system', content: judge ? judgeSystem() : 'ordinary production prompt' },
      {
        role: 'user',
        content: judge ? '<evaluation-data>{"answer":"SECRET_BODY"}</evaluation-data>' : 'Original 😀\r\nquestion SECRET_BODY'
      }
    ],
    stream: true
  })
const judgeSystem = () => judge.system
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'real-quality-network-'))
  directories.push(path)
  return path
}
function childLine(child: ChildProcess) {
  return new Promise<string>((resolve, reject) => {
    let content = ''
    const finish = (error?: Error) => {
        clearTimeout(timer)
        child.removeListener('error', failed)
        child.removeListener('exit', earlyExit)
        child.stdout?.removeListener('data', data)
        if (error) reject(error)
        else resolve(content.trim())
      },
      failed = (error: Error) => finish(error),
      earlyExit = () => finish(new Error('OWNED_CHILD_EARLY_EXIT')),
      data = (part: Buffer) => {
        content += part.toString()
        if (content.includes('\n')) finish()
      },
      timer = setTimeout(() => finish(new Error('OWNED_CHILD_READY_TIMEOUT')), 3000)
    child.once('error', failed)
    child.once('exit', earlyExit)
    child.stdout!.on('data', data)
  })
}
async function host(
  options: {
    journal?: string
    endpoint?: string
    resumeJournalSha256?: string
    limits?: { generations: number; judges: number }
    localEmbedding?: RealQualityNetworkInput['localEmbedding']
    preparationOnly?: { bindingHash: string; forwarded: { generations: number; judges: number } }
    continuation?: RealQualityNetworkInput['continuation']
    callLimitAmendment?: { authorization: { path: string; sha256: string } }
    bootstrap?: (source: string) => string
    beforeAppend?: (data: string) => void
    afterAppend?: (data: string) => void
    onRealpath?: (path: string) => void
    spawn?: (...args: unknown[]) => ChildProcess
    forward?: typeof fetch
  } = {}
) {
  const journal = options.journal ?? join(directory(), 'journal.jsonl'),
    response = new Response('actual upstream stream'),
    forward = vi.fn(options.forward ?? (async () => response)),
    protocols = new Map<string, (request: Request) => Promise<Response>>(),
    ipcHandlers = new Map<string, (...args: unknown[]) => unknown>(),
    spawned: { args: unknown[]; receiver: unknown; child: ChildProcess }[] = [],
    childProcess = {
      spawn: function (this: unknown, ...args: unknown[]) {
        const child =
          options.spawn?.(...args) ??
          (Object.assign(new EventEmitter(), { pid: 1900000001, exitCode: null as number | null, signalCode: null }) as ChildProcess)
        spawned.push({ args, receiver: this, child })
        return child
      }
    },
    exits: (() => void)[] = [],
    processHost = {
      pid: process.pid,
      getBuiltinModule: (name: string) =>
        name === 'node:child_process'
          ? childProcess
          : name === 'node:fs' && (options.beforeAppend || options.afterAppend || options.onRealpath)
            ? {
                ...process.getBuiltinModule('node:fs'),
                appendFileSync: (file: number, data: string) => {
                  options.beforeAppend?.(data)
                  process.getBuiltinModule('node:fs').appendFileSync(file, data)
                  options.afterAppend?.(data)
                },
                realpathSync: (path: string) => {
                  options.onRealpath?.(path)
                  return process.getBuiltinModule('node:fs').realpathSync(path)
                }
              }
            : process.getBuiltinModule(name),
      kill: process.kill.bind(process),
      once: (event: string, callback: () => void) => {
        if (event === 'exit') exits.push(callback)
      }
    },
    electron = {
      app: { whenReady: async () => {} },
      ipcMain: {
        handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
          ipcHandlers.set(channel, listener)
        }
      },
      net: { fetch: forward },
      session: {
        defaultSession: {
          protocol: { handle: (scheme: string, callback: (request: Request) => Promise<Response>) => protocols.set(scheme, callback) }
        }
      }
    },
    context = {
      URL,
      Request,
      Response,
      Headers,
      AbortSignal,
      AbortController,
      TextEncoder,
      setImmediate,
      process: processHost,
      fetch: forward,
      require: (name: string) => {
        expect(name).toBe('electron')
        return electron
      }
    }
  const bootstrap = realQualityNetworkBootstrap({
    journal,
    endpoint: options.endpoint ?? endpoint,
    model,
    limits: options.limits ?? { generations: 2, judges: 1 },
    localEmbedding: options.localEmbedding,
    resumeJournalSha256: options.resumeJournalSha256,
    preparationOnly: options.preparationOnly,
    continuation: options.continuation,
    callLimitAmendment: options.callLimitAmendment
  })
  await runInNewContext(options.bootstrap?.(bootstrap) ?? bootstrap, context)
  const exit = () => exits.forEach((callback) => callback())
  cleanup.push(exit)
  return {
    context,
    electron,
    control: (context as typeof context & { __realQualityNetwork: RealQualityNetworkController }).__realQualityNetwork,
    journal,
    forward,
    response,
    protocols,
    ipcHandlers,
    childProcess,
    spawned,
    exit
  }
}

async function continued(authorization: Record<string, unknown> = {}) {
  const prior = await host({ limits: { generations: 21, judges: 4 } })
  for (const [purpose, count] of [
    ['generation', 9],
    ['judge', 4]
  ] as const) {
    prior.control.arm(purpose, 'historical-' + purpose)
    for (let n = 0; n < count; n++)
      await prior.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    prior.control.disarm()
  }
  prior.exit()
  const bindingHash = 'b'.repeat(64),
    historical = readFileSync(prior.journal, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => ({ ...JSON.parse(line), bindingHash }))
  writeFileSync(prior.journal, historical.map((row) => JSON.stringify(row) + '\n').join(''))
  const parentBytes = readFileSync(prior.journal),
    reviewPath = join(directory(), 'approved-review.md')
  writeFileSync(reviewPath, 'The actual review packet whose finite cumulative budget was approved.', { mode: 0o600 })
  const reviewPacket = { path: reviewPath, sha256: sha(readFileSync(reviewPath)) },
    approval = {
      kind: 'next-study-explicit-user-authorization',
      approved: true,
      cumulativeCallLimits: { generations: 28, judges: 10 },
      maximumControlledTotalUsd: 32,
      historicalForwardedRetained: { generations: 9, judges: 4 },
      maximumAdditionalCalls: { generations: 19, judges: 6 },
      judgeInputContract: 'independent-original-context-v2',
      reviewPacket,
      ...authorization
    },
    authorizationPath = join(directory(), 'authorization.json')
  writeFileSync(authorizationPath, JSON.stringify(approval), { mode: 0o444 })
  const continuation = {
    parent: {
      journal: prior.journal,
      bytes: parentBytes.length,
      sha256: sha(parentBytes),
      bindingHash,
      forwarded: { generations: 9, judges: 4 }
    },
    authorization: { path: authorizationPath, sha256: sha(readFileSync(authorizationPath)) }
  }
  return {
    prior,
    parentBytes,
    continuation,
    reviewPacket,
    journal: join(dirname(reviewPath), 'real-quality-continuation-' + continuation.authorization.sha256 + '.jsonl')
  }
}

/** Controlled temporary receipts exercise only the boundary. They authorize no
 * real trial, provider call, product evaluation or business-data operation. */
async function amendable(override: Record<string, unknown> = {}) {
  const prior = await continued(),
    legacy = await host({ ...prior, limits: { generations: 28, judges: 10 } })
  legacy.control.arm(['generation', 'judge'], 'synthetic-child-history')
  for (const [purpose, count] of [
    ['generation', 7],
    ['judge', 4]
  ] as const)
    for (let n = 0; n < count; n++)
      await legacy.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
  const state = legacy.control.read()
  legacy.exit()
  const prefix = readFileSync(prior.journal),
    reviewPath = join(dirname(prior.journal), 'technical-trial-review.md'),
    proposalPath = join(dirname(prior.journal), 'technical-trial-proposal.json')
  writeFileSync(reviewPath, 'Synthetic review pin for offline guard tests only.', { mode: 0o444 })
  writeFileSync(proposalPath, 'Synthetic proposal pin for offline guard tests only.', { mode: 0o444 })
  const reviewPacket = { path: reviewPath, sha256: sha(readFileSync(reviewPath)) },
    proposal = { path: proposalPath, sha256: sha(readFileSync(proposalPath)) },
    approval = {
      kind: 'explicit-t074-technical-trial-authorization',
      approved: true,
      userAnswer: 'SYNTHETIC OFFLINE UNIT TEST RECEIPT; NO REAL TRIAL AUTHORIZATION',
      priorAuthorization: prior.continuation.authorization,
      priorLimits: { generations: 28, judges: 10 },
      cumulativeCallLimits: { generations: 28, judges: 14 },
      maximumControlledTotalUsd: 32,
      historicalForwardedRetained: { generations: 16, judges: 8 },
      maximumAdditionalCalls: { generations: 12, judges: 6 },
      childPrefix: {
        journal: realpathSync(prior.journal),
        bytes: prefix.length,
        sha256: sha(prefix),
        bindingHash: state.bindingHash,
        forwarded: state.forwarded
      },
      reviewPacket,
      proposal,
      ...override
    },
    authorizationPath = join(dirname(prior.journal), 'technical-trial-authorization.json')
  writeFileSync(authorizationPath, JSON.stringify(approval), { mode: 0o444 })
  const callLimitAmendment = { authorization: { path: authorizationPath, sha256: sha(readFileSync(authorizationPath)) } }
  return {
    ...prior,
    prefix,
    approval,
    callLimitAmendment,
    amendmentOptions: {
      journal: prior.journal,
      continuation: prior.continuation,
      limits: { generations: 28, judges: 10 },
      resumeJournalSha256: sha(prefix),
      callLimitAmendment
    }
  }
}

function amendApproval(prior: Awaited<ReturnType<typeof amendable>>, edit: (approval: typeof prior.approval) => void) {
  const file = prior.callLimitAmendment.authorization.path,
    approval = JSON.parse(readFileSync(file, 'utf8')) as typeof prior.approval
  edit(approval)
  chmodSync(file, 0o644)
  writeFileSync(file, JSON.stringify(approval))
  chmodSync(file, 0o444)
  return { ...prior.amendmentOptions, callLimitAmendment: { authorization: { path: file, sha256: sha(readFileSync(file)) } } }
}

it('amends only the pinned closed child from cumulative 16/8 to 28/14 without changing its legacy binding or history', async () => {
  const prior = await amendable(),
    current = await host(prior.amendmentOptions)
  expect(current.control.read()).toMatchObject({
    bindingHash: prior.approval.childPrefix.bindingHash,
    forwarded: { generations: 16, judges: 8 }
  })
  expect(() => current.control.arm('generation', 'historical-generation')).toThrow('ACTION_INVALID')
  expect(() => current.control.arm('generation', 'synthetic-child-history')).toThrow('ACTION_INVALID')
  current.control.arm(['generation', 'judge'], 'single-explicit-technical-trial')
  for (const [purpose, count] of [
    ['generation', 12],
    ['judge', 6]
  ] as const) {
    for (let n = 0; n < count; n++)
      await current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    await expect(
      current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    ).rejects.toThrow('CALL_CAP')
  }
  expect(current.control.read().forwarded).toEqual({ generations: 28, judges: 14 })
  expect(current.control.read().armed).not.toBeNull()
  current.exit()
  const bytes = readFileSync(prior.journal),
    added = bytes
      .subarray(prior.prefix.length)
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  expect(bytes.subarray(0, prior.prefix.length)).toEqual(prior.prefix)
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
  expect(added[0]).toMatchObject({
    kind: 'call-limit-amendment',
    authorization: prior.callLimitAmendment.authorization,
    effectiveLimits: { generations: 28, judges: 14 }
  })
  expect(added[1].kind).toBe('session-open')
  expect(added.slice(-2).map((row) => row.kind)).toEqual(['disarm', 'session-close'])
  expect(added.filter((row) => row.kind === 'call-limit-amendment')).toHaveLength(1)
  const resumed = await host({ ...prior.amendmentOptions, resumeJournalSha256: sha(bytes) })
  expect(resumed.control.read().forwarded).toEqual({ generations: 28, judges: 14 })
  expect(() => resumed.control.arm('judge', 'another-trial')).toThrow('CAP_EXHAUSTED')
})

it('rejects an amended child without the same receipt before appending even while its judges remain below the legacy cap', async () => {
  const prior = await amendable(),
    current = await host(prior.amendmentOptions)
  current.exit()
  const bytes = readFileSync(prior.journal)
  await expect(host({ ...prior.amendmentOptions, callLimitAmendment: undefined, resumeJournalSha256: sha(bytes) })).rejects.toThrow(
    'AMENDMENT'
  )
  expect(readFileSync(prior.journal)).toEqual(bytes)
})

it.each([
  ['unapproved', { approved: false }],
  ['wrong-kind', { kind: 'unrelated-authorization' }],
  ['missing-answer', { userAnswer: undefined }],
  ['blank-answer', { userAnswer: ' ' }],
  ['different-prior-approval', { priorAuthorization: { path: '/other.json', sha256: 'a'.repeat(64) } }],
  ['different-legacy-limit', { priorLimits: { generations: 28, judges: 9 } }],
  ['larger-generation-limit', { cumulativeCallLimits: { generations: 29, judges: 14 } }],
  ['larger-judge-limit', { cumulativeCallLimits: { generations: 28, judges: 15 } }],
  ['larger-usd', { maximumControlledTotalUsd: 33 }],
  ['forgotten-history', { historicalForwardedRetained: { generations: 9, judges: 4 } }],
  ['larger-remainder', { maximumAdditionalCalls: { generations: 12, judges: 7 } }],
  ['missing-child-prefix', { childPrefix: undefined }],
  ['missing-review', { reviewPacket: undefined }],
  ['missing-proposal', { proposal: undefined }],
  ['unknown-scope-override', { bindingHash: 'a'.repeat(64) }],
  ['invalid-metadata', { recordedAt: 1 }]
])('rejects a correctly hashed %s amendment receipt without appending to either journal', async (_fault, override) => {
  const prior = await amendable(override)
  await expect(host(prior.amendmentOptions)).rejects.toThrow('AMENDMENT')
  expect(readFileSync(prior.journal)).toEqual(prior.prefix)
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
})

it.each(['bytes', 'sha256', 'bindingHash', 'journal', 'forwarded'] as const)(
  'rejects an approved-looking replacement child prefix %s',
  async (field) => {
    const prior = await amendable(),
      options = amendApproval(prior, (approval) => {
        if (field === 'bytes') approval.childPrefix.bytes--
        else if (field === 'sha256' || field === 'bindingHash') approval.childPrefix[field] = '0'.repeat(64)
        else if (field === 'journal') approval.childPrefix.journal = join(directory(), 'another-child.jsonl')
        else approval.childPrefix.forwarded = { generations: 16, judges: 7 }
      })
    await expect(host(options)).rejects.toThrow('AMENDMENT')
    expect(readFileSync(prior.journal)).toEqual(prior.prefix)
  }
)

it.each(['authorization', 'reviewPacket', 'proposal'] as const)(
  'rejects a changed or symlinked amendment %s pin before opening a session',
  async (field) => {
    const prior = await amendable(),
      file = field === 'authorization' ? prior.callLimitAmendment.authorization.path : prior.approval[field].path,
      original = readFileSync(file)
    chmodSync(file, 0o644)
    appendFileSync(file, 'unapproved change')
    chmodSync(file, 0o444)
    await expect(host(prior.amendmentOptions)).rejects.toThrow('AMENDMENT')
    rmSync(file)
    const target = file + '.target'
    writeFileSync(target, original, { mode: 0o444 })
    symlinkSync(target, file)
    await expect(host(prior.amendmentOptions)).rejects.toThrow('AMENDMENT')
    expect(readFileSync(prior.journal)).toEqual(prior.prefix)
  }
)

it('requires a readonly approval file and preserves a valid receipt with normal audit metadata', async () => {
  const prior = await amendable({ questionItemId: 'synthetic-question', recordedAt: '2026-11-17T00:00:00Z' }),
    file = prior.callLimitAmendment.authorization.path
  chmodSync(file, 0o644)
  await expect(host(prior.amendmentOptions)).rejects.toThrow('AMENDMENT_AUTHORIZATION_CHANGED')
  expect(readFileSync(prior.journal)).toEqual(prior.prefix)
  chmodSync(file, 0o444)
  const current = await host(prior.amendmentOptions)
  expect(current.control.read().forwarded).toEqual({ generations: 16, judges: 8 })
})

it.each(['authorization', 'reviewPacket', 'proposal', 'parent', 'priorAuthorization', 'priorReview'] as const)(
  'blocks every physical forward if the admitted %s pin changes',
  async (field) => {
    const prior = await amendable(),
      current = await host(prior.amendmentOptions),
      file =
        field === 'authorization'
          ? prior.callLimitAmendment.authorization.path
          : field === 'parent'
            ? prior.continuation.parent.journal
            : field === 'priorAuthorization'
              ? prior.continuation.authorization.path
              : field === 'priorReview'
                ? prior.reviewPacket.path
                : prior.approval[field].path
    current.control.arm(['generation', 'judge'], 'admitted-before-pin-change')
    const bytes = readFileSync(prior.journal)
    chmodSync(file, 0o644)
    appendFileSync(file, 'changed after admission')
    chmodSync(file, 0o444)
    await expect(current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow('CHANGED')
    expect(current.forward).not.toHaveBeenCalled()
    expect(readFileSync(prior.journal)).toEqual(bytes)
    expect(() => current.control.read()).toThrow('CHANGED')
  }
)

it('cannot create a new journal, select effective limits as a new binding, or use the preparation-only override for an amendment', async () => {
  const prior = await amendable(),
    missing = join(directory(), 'another-child.jsonl')
  for (const options of [
    { ...prior.amendmentOptions, journal: missing },
    { ...prior.amendmentOptions, resumeJournalSha256: undefined },
    { ...prior.amendmentOptions, limits: { generations: 28, judges: 14 } },
    { ...prior.amendmentOptions, continuation: undefined },
    {
      ...prior.amendmentOptions,
      preparationOnly: { bindingHash: prior.approval.childPrefix.bindingHash, forwarded: { generations: 16, judges: 8 } }
    }
  ])
    await expect(host(options)).rejects.toThrow()
  expect(existsSync(missing)).toBe(false)
  expect(readFileSync(prior.journal)).toEqual(prior.prefix)
})

it('does not grant a copied receipt a new child or another amendment on the original child', async () => {
  const prior = await amendable(),
    current = await host(prior.amendmentOptions)
  current.exit()
  const bytes = readFileSync(prior.journal),
    copyPath = join(directory(), 'copied-amendment.json'),
    childCopy = join(dirname(copyPath), 'copied-child.jsonl')
  writeFileSync(copyPath, readFileSync(prior.callLimitAmendment.authorization.path), { mode: 0o444 })
  writeFileSync(childCopy, bytes)
  for (const journal of [prior.journal, childCopy])
    await expect(
      host({
        ...prior.amendmentOptions,
        journal,
        resumeJournalSha256: sha(bytes),
        callLimitAmendment: { authorization: { path: copyPath, sha256: prior.callLimitAmendment.authorization.sha256 } }
      })
    ).rejects.toThrow()
  expect(readFileSync(prior.journal)).toEqual(bytes)
  expect(readFileSync(childCopy)).toEqual(bytes)
})

it.each(['send-action', 'arm-purpose', 'disarm', 'unknown-kind'] as const)(
  'replays the whole child history and rejects a newly pinned forged %s fact',
  async (fault) => {
    const prior = await amendable(),
      rows = prior.prefix
        .toString()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    if (fault === 'send-action') rows.find((row) => row.kind === 'accepted-before-forward').actionHash = 'a'.repeat(64)
    else if (fault === 'arm-purpose') rows.find((row) => row.kind === 'arm').purposes = ['generation']
    else if (fault === 'disarm') rows.find((row) => row.kind === 'disarm').actionHash = 'a'.repeat(64)
    else rows.find((row) => row.kind === 'response').kind = 'unrecognized'
    const bytes = Buffer.from(rows.map((row) => JSON.stringify(row) + '\n').join(''))
    writeFileSync(prior.journal, bytes)
    const options = amendApproval(prior, (approval) => {
      approval.childPrefix.bytes = bytes.length
      approval.childPrefix.sha256 = sha(bytes)
    })
    await expect(host({ ...options, resumeJournalSha256: sha(bytes) })).rejects.toThrow('JOURNAL')
    expect(readFileSync(prior.journal)).toEqual(bytes)
  }
)

it('does not apply the amendment retrospectively to old spending after the approved prefix', async () => {
  const prior = await amendable(),
    legacy = await host({ ...prior.amendmentOptions, callLimitAmendment: undefined })
  legacy.control.arm('judge', 'unamended-late-spend')
  await legacy.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(true) })
  legacy.exit()
  const bytes = readFileSync(prior.journal)
  await expect(host({ ...prior.amendmentOptions, resumeJournalSha256: sha(bytes) })).rejects.toThrow('AMENDMENT_HISTORY_INVALID')
  expect(readFileSync(prior.journal)).toEqual(bytes)
})

it('rejects duplicate or changed amendment rows even with a fresh whole-journal hash', async () => {
  const prior = await amendable(),
    current = await host(prior.amendmentOptions)
  current.exit()
  const original = readFileSync(prior.journal),
    rows = original
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    marker = rows.find((row) => row.kind === 'call-limit-amendment')
  const changed = rows.map((row) => (row === marker ? { ...row, effectiveLimits: { generations: 28, judges: 15 } } : row))
  for (const items of [changed, [...rows, { ...marker, n: rows.length }]]) {
    const bytes = Buffer.from(items.map((row) => JSON.stringify(row) + '\n').join(''))
    writeFileSync(prior.journal, bytes)
    await expect(host({ ...prior.amendmentOptions, resumeJournalSha256: sha(bytes) })).rejects.toThrow('AMENDMENT_HISTORY_INVALID')
    expect(readFileSync(prior.journal)).toEqual(bytes)
  }
})

it('rejects overlapping child sessions whose previous unclosed owner is still alive, even when the prefix is newly approved', async () => {
  const prior = await amendable(),
    rows = prior.prefix
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    start = rows.findIndex((row) => row.kind === 'session-open'),
    sessionId = 'forged-overlap-with-live-owner'
  for (const row of rows.slice(start + 1)) row.sessionId = sessionId
  rows.splice(start + 1, 0, { ...rows[start], sessionId })
  rows.forEach((row, n) => {
    row.n = n
  })
  const bytes = Buffer.from(rows.map((row) => JSON.stringify(row) + '\n').join(''))
  writeFileSync(prior.journal, bytes)
  const options = amendApproval(prior, (approval) => {
    approval.childPrefix.bytes = bytes.length
    approval.childPrefix.sha256 = sha(bytes)
  })
  await expect(host({ ...options, resumeJournalSha256: sha(bytes) })).rejects.toThrow('OWNER_ACTIVE')
  expect(readFileSync(prior.journal)).toEqual(bytes)
})

it('keeps a fsynced amendment fenced and resumable if startup stops before writing session-open', async () => {
  const prior = await amendable()
  await expect(
    host({
      ...prior.amendmentOptions,
      beforeAppend: (data) => {
        if (JSON.parse(data).kind === 'session-open') throw new Error('CONTROLLED_STARTUP_STOP_AFTER_AMENDMENT')
      }
    })
  ).rejects.toThrow('CONTROLLED_STARTUP_STOP_AFTER_AMENDMENT')
  const bytes = readFileSync(prior.journal),
    added = bytes
      .subarray(prior.prefix.length)
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  expect(added).toHaveLength(1)
  expect(added[0].kind).toBe('call-limit-amendment')
  expect(bytes.subarray(0, prior.prefix.length)).toEqual(prior.prefix)
  await expect(host({ ...prior.amendmentOptions, callLimitAmendment: undefined, resumeJournalSha256: sha(bytes) })).rejects.toThrow(
    'AMENDMENT_REQUIRED'
  )
  const resumed = await host({ ...prior.amendmentOptions, resumeJournalSha256: sha(bytes) })
  expect(resumed.control.read().forwarded).toEqual({ generations: 16, judges: 8 })
  expect(
    readFileSync(prior.journal, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"kind":"call-limit-amendment"'))
  ).toHaveLength(1)
})

it('refuses the amendment under the older known-kind admission check before changing any journal bytes', async () => {
  const prior = await amendable(),
    current = await host(prior.amendmentOptions)
  current.exit()
  const bytes = readFileSync(prior.journal)
  await expect(
    host({
      ...prior.amendmentOptions,
      callLimitAmendment: undefined,
      resumeJournalSha256: sha(bytes),
      bootstrap: (source) => {
        // Recreate exactly the previous reader's known-kind set. Its unchanged
        // replay admission must reject the new control row before opening.
        const legacy = source.replace(/(["'])local-runtime-exit\1,\s*(["'])call-limit-amendment\2/, '"local-runtime-exit"')
        expect(legacy).not.toBe(source)
        return legacy
      }
    })
  ).rejects.toThrow('JOURNAL_BINDING_MISMATCH')
  expect(readFileSync(prior.journal)).toEqual(bytes)
})

it('retains paid amendment credit after a transport failure and cannot replay the uncertain action on resume', async () => {
  const prior = await amendable(),
    current = await host({
      ...prior.amendmentOptions,
      forward: async () => {
        throw new Error('CONTROLLED_TRANSPORT_FAILURE')
      }
    })
  current.control.arm('judge', 'uncertain-amendment-send')
  await expect(current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(true) })).rejects.toThrow(
    'CONTROLLED_TRANSPORT_FAILURE'
  )
  expect(current.control.read().forwarded).toEqual({ generations: 16, judges: 9 })
  current.exit()
  const resumed = await host({ ...prior.amendmentOptions, resumeJournalSha256: sha(readFileSync(prior.journal)) })
  expect(resumed.control.read().forwarded).toEqual({ generations: 16, judges: 9 })
  expect(() => resumed.control.arm('judge', 'uncertain-amendment-send')).toThrow('ACTION_INVALID')
  expect(resumed.forward).not.toHaveBeenCalled()
})

it('serializes concurrent admissions against the six remaining authorized judge calls', async () => {
  const prior = await amendable(),
    current = await host(prior.amendmentOptions)
  current.control.arm('judge', 'concurrent-amendment-sends')
  const attempts = await Promise.allSettled(
    Array.from({ length: 10 }, () => current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(true) }))
  )
  expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(6)
  expect(current.forward).toHaveBeenCalledTimes(6)
  expect(current.control.read().forwarded).toEqual({ generations: 16, judges: 14 })
})

it('keeps amended credit and the uncertain action after an owned ordinary Node child exits without disarm or session-close', async () => {
  const prior = await amendable(),
    bootstrap = realQualityNetworkBootstrap({ ...prior.amendmentOptions, endpoint, model }),
    script = [
      'const electron = { app: { whenReady: async () => {} }, ipcMain: { handle() {} },',
      "net: { fetch: async () => { process.stdout.write('accepted\\n'); return new Promise(() => {}) } },",
      'session: { defaultSession: { protocol: { handle() {} } } } }',
      'const bootstrap = ' + JSON.stringify(bootstrap),
      "Function('require', 'return ' + bootstrap)(() => electron).then(() => {",
      "globalThis.__realQualityNetwork.arm('judge', 'uncertain-amended-child-send')",
      'setInterval(() => {}, 1000)',
      'return electron.net.fetch(' +
        JSON.stringify(endpoint + '/chat/completions') +
        ", { method: 'POST', body: " +
        JSON.stringify(body(true)) +
        ' })',
      '}).catch(() => process.exit(7))'
    ].join('\n'),
    child = spawnNode(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
    exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    expect(await childLine(child)).toBe('accepted')
    expect(child.kill('SIGKILL')).toBe(true)
    await exited
    const bytes = readFileSync(prior.journal),
      added = bytes
        .subarray(prior.prefix.length)
        .toString()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    expect(added.filter((row) => row.kind === 'accepted-before-forward')).toHaveLength(1)
    expect(added.some((row) => row.kind === 'disarm' || row.kind === 'session-close')).toBe(false)
    const resumed = await host({ ...prior.amendmentOptions, resumeJournalSha256: sha(bytes) })
    expect(resumed.control.read().forwarded).toEqual({ generations: 16, judges: 9 })
    expect(() => resumed.control.arm('judge', 'uncertain-amended-child-send')).toThrow('ACTION_INVALID')
    expect(resumed.forward).not.toHaveBeenCalled()
    resumed.exit()
    const observedAgain = await host({ ...prior.amendmentOptions, resumeJournalSha256: sha(readFileSync(prior.journal)) })
    expect(observedAgain.control.read().forwarded).toEqual({ generations: 16, judges: 9 })
    expect(() => observedAgain.control.arm('judge', 'uncertain-amended-child-send')).toThrow('ACTION_INVALID')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
})

it('does not grant another budget by copying the same approved JSON and choosing its copied-file journal', async () => {
  const prior = await continued(),
    current = await host({ ...prior, limits: { generations: 28, judges: 10 } })
  current.control.arm('generation', 'first-approved-spend')
  await current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  current.exit()
  const childBytes = readFileSync(prior.journal),
    copyPath = join(directory(), 'same-authorization.json')
  writeFileSync(copyPath, readFileSync(prior.continuation.authorization.path), { mode: 0o444 })
  expect(sha(readFileSync(copyPath))).toBe(prior.continuation.authorization.sha256)
  for (const journal of [
    copyPath + '.network.jsonl',
    join(dirname(copyPath), 'real-quality-continuation-' + prior.continuation.authorization.sha256 + '.jsonl')
  ]) {
    await expect(
      host({
        journal,
        limits: { generations: 28, judges: 10 },
        continuation: { ...prior.continuation, authorization: { ...prior.continuation.authorization, path: copyPath } }
      })
    ).rejects.toThrow('CONTINUATION_JOURNAL_REQUIRED')
    expect(existsSync(journal)).toBe(false)
  }
  expect(readFileSync(prior.journal)).toEqual(childBytes)
})

it('does not mint another budget when both the parent journal and its identical approval are copied to another directory', async () => {
  const prior = await continued(),
    current = await host({ ...prior, limits: { generations: 28, judges: 10 } })
  current.control.arm('generation', 'first-approved-spend')
  await current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  current.exit()
  const childBytes = readFileSync(prior.journal),
    copyDirectory = directory(),
    parentCopy = join(copyDirectory, 'parent.jsonl'),
    authorizationCopy = join(copyDirectory, 'authorization.json')
  writeFileSync(parentCopy, prior.parentBytes)
  writeFileSync(authorizationCopy, readFileSync(prior.continuation.authorization.path), { mode: 0o444 })
  const continuation = {
    parent: { ...prior.continuation.parent, journal: parentCopy },
    authorization: { ...prior.continuation.authorization, path: authorizationCopy }
  }
  for (const journal of [
    authorizationCopy + '.network.jsonl',
    join(copyDirectory, 'real-quality-continuation-' + continuation.authorization.sha256 + '.jsonl')
  ]) {
    await expect(host({ journal, limits: { generations: 28, judges: 10 }, continuation })).rejects.toThrow('CONTINUATION_JOURNAL_REQUIRED')
    expect(existsSync(journal)).toBe(false)
  }
  await expect(
    host({ journal: prior.journal, limits: { generations: 28, judges: 10 }, continuation, resumeJournalSha256: sha(childBytes) })
  ).rejects.toThrow('JOURNAL_BINDING_MISMATCH')
  expect(readFileSync(prior.journal)).toEqual(childBytes)
})

it.each([undefined, { path: 'relative-review.md', sha256: 'a'.repeat(64) }, { path: '/review.md', sha256: 'not-a-hash' }])(
  'requires an actual approved review packet pin before creating a successor (%j)',
  async (reviewPacket) => {
    const prior = await continued({ reviewPacket })
    await expect(host({ ...prior, limits: { generations: 28, judges: 10 } })).rejects.toThrow('CONTINUATION_AUTHORIZATION_REQUIRED')
    expect(existsSync(prior.journal)).toBe(false)
  }
)

it.each(['hash', 'symlink'] as const)('rejects a %s mismatch in the approved review packet before opening a successor', async (change) => {
  const prior = await continued()
  if (change === 'hash') writeFileSync(prior.reviewPacket.path, 'Different unapproved review')
  else {
    const target = prior.reviewPacket.path + '.target'
    writeFileSync(target, readFileSync(prior.reviewPacket.path))
    rmSync(prior.reviewPacket.path)
    symlinkSync(target, prior.reviewPacket.path)
  }
  await expect(host({ ...prior, limits: { generations: 28, judges: 10 } })).rejects.toThrow('CONTINUATION_REVIEW_PACKET_CHANGED')
  expect(existsSync(prior.journal)).toBe(false)
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
})

it('allows a historical 600 review packet but blocks physical forwarding if its approved bytes change after admission', async () => {
  const prior = await continued()
  chmodSync(prior.reviewPacket.path, 0o600)
  const current = await host({ ...prior, limits: { generations: 28, judges: 10 } })
  current.control.arm('generation', 'before-approved-review-change')
  const childBytes = readFileSync(prior.journal)
  appendFileSync(prior.reviewPacket.path, ' changed after admission')
  await expect(current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow(
    'CONTINUATION_REVIEW_PACKET_CHANGED'
  )
  expect(current.forward).not.toHaveBeenCalled()
  expect(readFileSync(prior.journal)).toEqual(childBytes)
})

it('inherits actual historical paid credit once under a new authorized v2 journal and keeps cumulative caps on resume', async () => {
  const prior = await continued(),
    options = { journal: prior.journal, continuation: prior.continuation, limits: { generations: 28, judges: 10 } },
    current = await host(options)
  expect(current.control.read().forwarded).toEqual({ generations: 9, judges: 4 })
  expect(current.control.read().bindingHash).not.toBe(prior.continuation.parent.bindingHash)
  expect(() => current.control.arm('generation', 'historical-generation')).toThrow('ACTION_INVALID')
  for (const [purpose, count] of [
    ['generation', 19],
    ['judge', 6]
  ] as const) {
    current.control.arm(purpose, 'new-' + purpose)
    for (let n = 0; n < count; n++)
      await current.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    await expect(
      current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    ).rejects.toThrow('CALL_CAP')
    current.control.disarm()
  }
  expect(current.control.read().forwarded).toEqual({ generations: 28, judges: 10 })
  expect(current.forward).toHaveBeenCalledTimes(25)
  current.exit()
  const resumed = await host({ ...options, resumeJournalSha256: sha(readFileSync(prior.journal)) })
  expect(resumed.control.read().forwarded).toEqual({ generations: 28, judges: 10 })
  expect(() => resumed.control.arm('judge', 'another-new-action')).toThrow('CAP_EXHAUSTED')
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
  expect(readFileSync(prior.journal, 'utf8')).not.toContain('SECRET_BODY')
})

it.each([
  ['unapproved', { approved: false }],
  ['wrong-kind', { kind: 'unrelated-file' }],
  ['larger-count', { cumulativeCallLimits: { generations: 29, judges: 10 } }],
  ['larger-usd', { maximumControlledTotalUsd: 33 }],
  ['different-history', { historicalForwardedRetained: { generations: 8, judges: 4 } }],
  ['different-remainder', { maximumAdditionalCalls: { generations: 20, judges: 6 } }],
  ['old-judge-contract', { judgeInputContract: 'independent-original-context-v1' }]
])('rejects a correctly hashed %s authorization without creating a paid successor', async (_name, authorization) => {
  const prior = await continued(authorization as Record<string, unknown>)
  await expect(host({ ...prior, limits: { generations: 28, judges: 10 } })).rejects.toThrow('CONTINUATION_AUTHORIZATION')
  expect(existsSync(prior.journal)).toBe(false)
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
})

it('requires the exact closed parent pin and refuses caller-supplied replacement counters', async () => {
  const prior = await continued()
  for (const parent of [
    { ...prior.continuation.parent, bytes: prior.parentBytes.length - 1 },
    { ...prior.continuation.parent, sha256: 'a'.repeat(64) },
    { ...prior.continuation.parent, bindingHash: 'a'.repeat(64) },
    { ...prior.continuation.parent, forwarded: { generations: 0, judges: 0 } }
  ]) {
    await expect(
      host({ journal: prior.journal, limits: { generations: 28, judges: 10 }, continuation: { ...prior.continuation, parent } })
    ).rejects.toThrow('CONTINUATION')
    expect(existsSync(prior.journal)).toBe(false)
  }
  const openTail = prior.parentBytes.toString().trim().split('\n').slice(0, -1).join('\n') + '\n'
  writeFileSync(prior.continuation.parent.journal, openTail)
  await expect(
    host({
      journal: prior.journal,
      limits: { generations: 28, judges: 10 },
      continuation: {
        ...prior.continuation,
        parent: { ...prior.continuation.parent, bytes: Buffer.byteLength(openTail), sha256: sha(openTail) }
      }
    })
  ).rejects.toThrow('CONTINUATION_PARENT_NOT_CLOSED')
  expect(existsSync(prior.journal)).toBe(false)
})

it('binds one successor path to the approval and cannot substitute a preparation-only bridge', async () => {
  const prior = await continued()
  await expect(host({ ...prior, journal: join(directory(), 'another.jsonl'), limits: { generations: 28, judges: 10 } })).rejects.toThrow(
    'CONTINUATION_JOURNAL_REQUIRED'
  )
  await expect(
    host({
      ...prior,
      limits: { generations: 28, judges: 10 },
      preparationOnly: { bindingHash: prior.continuation.parent.bindingHash, forwarded: { generations: 9, judges: 4 } },
      resumeJournalSha256: prior.continuation.parent.sha256
    })
  ).rejects.toThrow('CONTINUATION')
})

it('observes an existing child in preparation-only mode with all inherited and child credit retained', async () => {
  const prior = await continued(),
    options = { journal: prior.journal, continuation: prior.continuation, limits: { generations: 28, judges: 10 } },
    paid = await host(options)
  for (const [purpose, count] of [
    ['generation', 7],
    ['judge', 4]
  ] as const) {
    paid.control.arm(purpose, 'child-' + purpose)
    for (let n = 0; n < count; n++)
      await paid.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    paid.control.disarm()
  }
  paid.exit()
  const before = readFileSync(prior.journal),
    bindingHash = paid.control.read().bindingHash,
    current = await host({
      ...options,
      resumeJournalSha256: sha(before),
      preparationOnly: { bindingHash, forwarded: { generations: 16, judges: 8 } }
    })
  expect(current.control.read().forwarded).toEqual({ generations: 16, judges: 8 })
  for (const purpose of ['generation', 'judge'] as const)
    expect(() => current.control.arm(purpose, 'forbidden-child-' + purpose)).toThrow('REAL_QUALITY_PREPARATION_ONLY')
  for (const send of [current.context.fetch, current.electron.net.fetch, current.protocols.get('https')!])
    await expect(send(new Request(endpoint + '/chat/completions', { method: 'POST', body: body() }))).rejects.toThrow(
      'REAL_QUALITY_PREPARATION_ONLY'
    )
  expect(current.forward).not.toHaveBeenCalled()
  expect(current.control.read().forwarded).toEqual({ generations: 16, judges: 8 })
  current.exit()
  expect(readFileSync(prior.journal).subarray(0, before.length)).toEqual(before)
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
  const last = JSON.parse(readFileSync(prior.journal, 'utf8').trim().split('\n').at(-1)!)
  expect(last.kind).toBe('session-close')
})

it('cannot create a child by combining preparation-only with a continuation', async () => {
  const prior = await continued()
  await expect(
    host({
      ...prior,
      limits: { generations: 28, judges: 10 },
      resumeJournalSha256: prior.continuation.parent.sha256,
      preparationOnly: { bindingHash: prior.continuation.parent.bindingHash, forwarded: { generations: 9, judges: 4 } }
    })
  ).rejects.toThrow('CONTINUATION')
  expect(existsSync(prior.journal)).toBe(false)
})

it.each(['binding', 'counters'] as const)('rejects changed preparation-only child %s without appending a session', async (changed) => {
  const prior = await continued(),
    options = { journal: prior.journal, continuation: prior.continuation, limits: { generations: 28, judges: 10 } },
    paid = await host(options)
  paid.exit()
  const before = readFileSync(prior.journal)
  await expect(
    host({
      ...options,
      resumeJournalSha256: sha(before),
      preparationOnly: {
        bindingHash: changed === 'binding' ? 'c'.repeat(64) : paid.control.read().bindingHash,
        forwarded: changed === 'counters' ? { generations: 0, judges: 0 } : { generations: 9, judges: 4 }
      }
    })
  ).rejects.toThrow(changed === 'binding' ? 'JOURNAL_BINDING_MISMATCH' : 'PREPARATION_COUNTERS_CHANGED')
  expect(readFileSync(prior.journal)).toEqual(before)
})

it('inherits a dead historical session followed by a normal closed recovery without forgiving its consumed credit', async () => {
  const prior = await continued(),
    rows = prior.parentBytes
      .toString()
      .trim()
      .split('\n')
      .slice(0, -1)
      .map((line) => {
        const row = JSON.parse(line)
        return row.kind === 'session-open' ? { ...row, pid: 1900000001 } : row
      })
  writeFileSync(prior.continuation.parent.journal, rows.map((row) => JSON.stringify(row) + '\n').join(''))
  const recovered = await host({
    journal: prior.continuation.parent.journal,
    limits: { generations: 21, judges: 4 },
    resumeJournalSha256: sha(readFileSync(prior.continuation.parent.journal)),
    preparationOnly: { bindingHash: prior.continuation.parent.bindingHash, forwarded: { generations: 9, judges: 4 } }
  })
  recovered.exit()
  const bytes = readFileSync(prior.continuation.parent.journal),
    current = await host({
      ...prior,
      limits: { generations: 28, judges: 10 },
      continuation: { ...prior.continuation, parent: { ...prior.continuation.parent, bytes: bytes.length, sha256: sha(bytes) } }
    })
  expect(current.control.read().forwarded).toEqual({ generations: 9, judges: 4 })
  expect(() => current.control.arm('judge', 'historical-judge')).toThrow('ACTION_INVALID')
})

it('does not reset successor spending by refreshing an unchanged-count parent pin', async () => {
  const prior = await continued(),
    options = { journal: prior.journal, continuation: prior.continuation, limits: { generations: 28, judges: 10 } },
    current = await host(options)
  current.control.arm('generation', 'new-paid-action')
  await current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  current.exit()
  const childBytes = readFileSync(prior.journal),
    observer = await host({
      journal: prior.continuation.parent.journal,
      limits: { generations: 21, judges: 4 },
      resumeJournalSha256: prior.continuation.parent.sha256,
      preparationOnly: { bindingHash: prior.continuation.parent.bindingHash, forwarded: { generations: 9, judges: 4 } }
    })
  observer.exit()
  const bytes = readFileSync(prior.continuation.parent.journal)
  await expect(
    host({
      ...options,
      resumeJournalSha256: sha(childBytes),
      continuation: { ...prior.continuation, parent: { ...prior.continuation.parent, bytes: bytes.length, sha256: sha(bytes) } }
    })
  ).rejects.toThrow('JOURNAL_BINDING_MISMATCH')
  expect(readFileSync(prior.journal)).toEqual(childBytes)
})

it('retains a successor transport error as spent credit and refuses to repeat its uncertain action', async () => {
  const prior = await continued(),
    options = { journal: prior.journal, continuation: prior.continuation, limits: { generations: 28, judges: 10 } },
    current = await host({
      ...options,
      forward: async () => {
        throw new TypeError('fetch failed')
      }
    })
  current.control.arm('generation', 'new-uncertain-action')
  await expect(current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow('fetch failed')
  current.exit()
  const resumed = await host({ ...options, resumeJournalSha256: sha(readFileSync(prior.journal)) })
  expect(resumed.control.read().forwarded).toEqual({ generations: 10, judges: 4 })
  expect(() => resumed.control.arm('generation', 'new-uncertain-action')).toThrow('ACTION_INVALID')
  expect(resumed.forward).not.toHaveBeenCalled()
})

it('rechecks approval immutability and the successor header rather than accepting a newly supplied journal hash alone', async () => {
  const prior = await continued(),
    options = { journal: prior.journal, continuation: prior.continuation, limits: { generations: 28, judges: 10 } }
  chmodSync(prior.continuation.authorization.path, 0o644)
  await expect(host(options)).rejects.toThrow('CONTINUATION_AUTHORIZATION_CHANGED')
  expect(existsSync(prior.journal)).toBe(false)
  chmodSync(prior.continuation.authorization.path, 0o444)
  const current = await host(options)
  current.exit()
  const rows = readFileSync(prior.journal, 'utf8').trim().split('\n'),
    first = JSON.parse(rows[0])
  first.continuation.parent.forwarded.generations = 0
  rows[0] = JSON.stringify(first)
  writeFileSync(prior.journal, rows.join('\n') + '\n')
  await expect(host({ ...options, resumeJournalSha256: sha(readFileSync(prior.journal)) })).rejects.toThrow('JOURNAL_BINDING_MISMATCH')
})

it.each(['parent', 'authorization'] as const)('blocks a physical send if the pinned %s changes after admission', async (changed) => {
  const prior = await continued(),
    current = await host({ ...prior, limits: { generations: 28, judges: 10 } })
  current.control.arm('generation', 'admitted-before-change')
  if (changed === 'parent') appendFileSync(prior.continuation.parent.journal, '{}\n')
  else {
    chmodSync(prior.continuation.authorization.path, 0o644)
    appendFileSync(prior.continuation.authorization.path, '\n')
    chmodSync(prior.continuation.authorization.path, 0o444)
  }
  await expect(current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow('CONTINUATION')
  expect(current.forward).not.toHaveBeenCalled()
})

it('cannot redirect the historical journal pin through an extra object field', async () => {
  const prior = await continued(),
    shadow = join(directory(), 'shadow.jsonl')
  writeFileSync(shadow, prior.parentBytes)
  const extended = { ...prior.continuation, parent: { ...prior.continuation.parent, path: shadow } },
    current = await host({
      ...prior,
      limits: { generations: 28, judges: 10 },
      continuation: extended
    })
  current.control.arm('generation', 'before-historical-journal-change')
  appendFileSync(prior.continuation.parent.journal, '{}\n')
  await expect(current.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow(
    'CONTINUATION_PARENT_CHANGED'
  )
  expect(current.forward).not.toHaveBeenCalled()
})

it('preparation inherits the sealed historical journal but cannot arm or forward any paid request', async () => {
  const limits = { generations: 21, judges: 4 },
    prior = await host({ limits })
  for (const [purpose, count] of [
    ['generation', 9],
    ['judge', 4]
  ] as const) {
    prior.control.arm(purpose, 'historical-' + purpose)
    for (let n = 0; n < count; n++)
      await prior.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(purpose === 'judge') })
    prior.control.disarm()
  }
  prior.exit()
  // The previous build's judge contract is history, not authorization for the
  // current build. This sealed metadata fixture models that different identity.
  const bindingHash = 'b'.repeat(64),
    historical = readFileSync(prior.journal, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => ({ ...JSON.parse(line), bindingHash }))
  writeFileSync(prior.journal, historical.map((row) => JSON.stringify(row) + '\n').join(''))
  const current = await host({
    journal: prior.journal,
    limits,
    resumeJournalSha256: sha(readFileSync(prior.journal)),
    preparationOnly: { bindingHash, forwarded: { generations: 9, judges: 4 } }
  })
  expect(current.control.read().forwarded).toEqual({ generations: 9, judges: 4 })
  expect(() => current.control.arm('generation', 'forbidden')).toThrow('REAL_QUALITY_PREPARATION_ONLY')
  expect(() => current.control.arm('judge', 'forbidden-judge')).toThrow('REAL_QUALITY_PREPARATION_ONLY')
  for (const send of [current.context.fetch, current.electron.net.fetch, current.protocols.get('https')!])
    await expect(send(new Request(endpoint + '/chat/completions', { method: 'POST', body: body() }))).rejects.toThrow(
      'REAL_QUALITY_PREPARATION_ONLY'
    )
  expect(current.forward).not.toHaveBeenCalled()
  expect(current.control.read().forwarded).toEqual({ generations: 9, judges: 4 })
  current.exit()
  await expect(
    host({
      journal: prior.journal,
      limits,
      resumeJournalSha256: sha(readFileSync(prior.journal)),
      preparationOnly: { bindingHash, forwarded: { generations: 0, judges: 0 } }
    })
  ).rejects.toThrow('REAL_QUALITY_PREPARATION_COUNTERS_CHANGED')
})

it.each(['direct', 'stable'] as const)('journal reentry at post-append parent realpath: %s observation', async (mode) => {
  const prior = await continued()
  let pending = false,
    entered = false,
    directError: unknown,
    stableRead: Promise<RealQualityNetworkState> | undefined
  const application = {
    evaluate: (operation: () => unknown) => runInNewContext('(' + operation.toString() + ')()', child!.context)
  } as unknown as Pick<ElectronApplication, 'evaluate'>
  const child: Awaited<ReturnType<typeof host>> = await host({
    journal: prior.journal,
    continuation: prior.continuation,
    limits: { generations: 28, judges: 10 },
    afterAppend: (data) => {
      if (JSON.parse(data).kind === 'response') pending = true
    },
    onRealpath: (path) => {
      if (path !== prior.continuation.parent.journal || !pending || entered) return
      entered = true
      if (mode === 'stable') stableRead = readRealQualityNetworkStable(application)
      else
        try {
          child!.control.read()
        } catch (error) {
          directError = error
        }
    }
  })
  child.control.arm('generation', 'controlled-reentry-action')
  await child.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  expect(entered).toBe(true)
  if (mode === 'direct') {
    expect(String(directError)).toContain('REAL_QUALITY_JOURNAL_CHANGED')
    // The outer append completes normally. A later read matches the actual
    // file again, but the nested strict read has already poisoned the guard.
    expect(child.control.read().journalSha256).toBe(sha(readFileSync(prior.journal)))
    expect(() => child!.control.arm('generation', 'after-reentry')).toThrow('REAL_QUALITY_BOUNDARY_CLOSED')
    expect(() => child!.exit()).toThrow('REAL_QUALITY_BOUNDARY_CLOSED')
  } else {
    expect(stableRead).toBeDefined()
    const state = await stableRead!
    expect(state.journalSha256).toBe(sha(readFileSync(prior.journal)))
    expect(state.forwarded).toEqual({ generations: 10, judges: 4 })
    expect(state.responses).toBe(1)
    child.exit()
    expect(JSON.parse(readFileSync(prior.journal, 'utf8').trim().split('\n').at(-1)!).kind).toBe('session-close')
  }
  expect(readFileSync(prior.continuation.parent.journal)).toEqual(prior.parentBytes)
})

it('stable journal observation still rejects a real external append instead of retrying or returning cached state', async () => {
  const value = await host(),
    application = {
      evaluate: (operation: () => unknown) => runInNewContext('(' + operation.toString() + ')()', value.context)
    } as unknown as Pick<ElectronApplication, 'evaluate'>
  appendFileSync(value.journal, '{"external":"unowned append"}\n')
  await expect(readRealQualityNetworkStable(application)).rejects.toThrow('REAL_QUALITY_JOURNAL_CHANGED')
  expect(() => value.control.arm('generation', 'after-real-change')).toThrow('REAL_QUALITY_BOUNDARY_CLOSED')
  expect(value.forward).not.toHaveBeenCalled()
})

it('denies unarmed traffic and forwards the original armed SDK bytes and untouched response with cancellation', async () => {
  const value = await host(),
    bytes = body(),
    abort = new AbortController()
  await expect(value.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: bytes })).rejects.toThrow()
  expect(value.forward).not.toHaveBeenCalled()
  value.control.arm('generation', 'already-recorded-action-1')
  const response = await value.electron.net.fetch(endpoint + '/chat/completions', {
    method: 'POST',
    body: bytes,
    headers: { authorization: 'Bearer SECRET_KEY' },
    signal: abort.signal
  })
  expect(response).toBe(value.response)
  expect(response.bodyUsed).toBe(false)
  const init = value.forward.mock.calls[0][1]!
  expect(init.body).toBe(bytes)
  expect(init.headers).toEqual({ authorization: 'Bearer SECRET_KEY' })
  expect(init.redirect).toBe('error')
  expect((init as RequestInit & { bypassCustomProtocolHandlers?: boolean }).bypassCustomProtocolHandlers).toBe(true)
  abort.abort()
  expect(init.signal?.aborted).toBe(true)
  value.control.disarm()
  const raw = readFileSync(value.journal, 'utf8')
  expect(raw).not.toMatch(/SECRET_KEY|SECRET_BODY|authorization|Original 😀/)
  expect(raw).toContain(sha(bytes))
  expect(value.control.read().forwarded).toEqual({ generations: 1, judges: 0 })
  value.exit()
})

it('rejects only optional today:briefing before its handler runs, while retaining other IPC and real fetch capability', async () => {
  const value = await host(),
    listener = vi.fn(async () => value.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })),
    other = vi.fn((_event, number: number) => number + 1)
  value.electron.ipcMain.handle('today:briefing', listener)
  value.electron.ipcMain.handle('actual:other-capability', other as (...args: unknown[]) => unknown)
  await expect(value.ipcHandlers.get('today:briefing')!({ sender: { id: 17 } }, 'SECRET_BODY')).rejects.toThrow(
    'REAL_QUALITY_OPTIONAL_BRIEFING_DISABLED'
  )
  expect(listener).not.toHaveBeenCalled()
  expect(value.ipcHandlers.get('actual:other-capability')).toBe(other)
  expect(value.ipcHandlers.get('actual:other-capability')!(null, 41)).toBe(42)
  expect(value.control.read()).toMatchObject({
    attempts: 0,
    denied: 0,
    optionalCapabilityInvocationsRejected: 1,
    forwarded: { generations: 0, judges: 0 }
  })
  expect(value.forward).not.toHaveBeenCalled()
  value.control.arm('generation', 'actual-armed-task')
  await value.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  value.exit()
  const next = await host({ journal: value.journal, resumeJournalSha256: sha(readFileSync(value.journal)) })
  expect(next.control.read()).toMatchObject({
    attempts: 1,
    optionalCapabilityInvocationsRejected: 1,
    forwarded: { generations: 1, judges: 0 }
  })
  const records = readFileSync(value.journal, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(records.find((row) => row.kind === 'optional-capability')).toMatchObject({
    capability: 'today:briefing',
    reasonCode: 'REAL_QUALITY_OPTIONAL_BRIEFING_DISABLED',
    senderId: 17
  })
  expect(readFileSync(value.journal, 'utf8')).not.toContain('SECRET_BODY')
  next.exit()
})

it('shares retry caps across net/global/protocol and restores consumed credit across an App restart', async () => {
  const value = await host({ limits: { generations: 2, judges: 1 } })
  value.control.arm('generation', 'recorded-1')
  await value.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  value.control.disarm()
  value.exit()
  const next = await host({
    journal: value.journal,
    resumeJournalSha256: sha(readFileSync(value.journal)),
    limits: { generations: 2, judges: 1 }
  })
  expect(next.control.read().forwarded.generations).toBe(1)
  await expect(next.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow()
  next.control.arm('generation', 'recorded-2')
  const request = new Request(endpoint + '/chat/completions', { method: 'POST', body: body() })
  await next.protocols.get('https')!(request)
  expect(request.bodyUsed).toBe(false)
  await expect(next.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow()
  expect(next.forward).toHaveBeenCalledTimes(1)
  expect(next.control.read().forwarded).toEqual({ generations: 2, judges: 0 })
  next.control.disarm()
  next.control.arm('judge', 'recorded-judge')
  await next.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(true) })
  expect(next.control.read().forwarded).toEqual({ generations: 2, judges: 1 })
  next.exit()
})

it('requires the exact post-exit journal pin for resume and never rearms an already used action', async () => {
  const value = await host()
  value.control.arm('generation', 'uncertain-existing-action')
  await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  value.exit()
  const pin = sha(readFileSync(value.journal))
  for (const wrong of [undefined, '0'.repeat(64), sha('changed')])
    await expect(host({ journal: value.journal, resumeJournalSha256: wrong })).rejects.toThrow()
  const next = await host({ journal: value.journal, resumeJournalSha256: pin })
  expect(() => next.control.arm('generation', 'uncertain-existing-action')).toThrow()
  expect(() => next.control.arm(['generation', 'judge'], 'uncertain-existing-action')).toThrow()
  expect(next.control.read().forwarded.generations).toBe(1)
  expect(next.forward).not.toHaveBeenCalled()
  next.exit()
  const missing = join(directory(), 'missing.jsonl')
  await expect(host({ journal: missing, resumeJournalSha256: pin })).rejects.toThrow()
  writeFileSync(missing, '')
  await expect(host({ journal: missing })).rejects.toThrow()
})

it('rejects another live owner without changing its journal', async () => {
  const value = await host(),
    pin = sha(readFileSync(value.journal))
  await expect(host({ journal: value.journal, resumeJournalSha256: pin })).rejects.toThrow('OWNER_ACTIVE')
  expect(sha(readFileSync(value.journal))).toBe(pin)
  value.control.arm('generation', 'live-owner-action')
  await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  value.exit()
})

it('restores credit durably spent before a real ordinary Node owner crashes, without resending its uncertain action', async () => {
  const journal = join(directory(), 'journal.jsonl'),
    limits = { generations: 1, judges: 0 },
    bootstrap = realQualityNetworkBootstrap({ journal, endpoint, model, limits }),
    script = [
      'const electron = { app: { whenReady: async () => {} }, ipcMain: { handle() {} },',
      "  net: { fetch: async () => { process.stdout.write('accepted\\n'); return new Promise(() => {}) } },",
      '  session: { defaultSession: { protocol: { handle() {} } } } }',
      'const bootstrap = ' + JSON.stringify(bootstrap),
      "Function('require', 'return ' + bootstrap)(() => electron).then(() => {",
      "  globalThis.__realQualityNetwork.arm('generation', 'uncertain-crashed-action')",
      '  setInterval(() => {}, 1000)',
      '  return electron.net.fetch(' +
        JSON.stringify(endpoint + '/chat/completions') +
        ", { method: 'POST', body: " +
        JSON.stringify(body()) +
        ' })',
      '}).catch(() => process.exit(7))'
    ].join('\n'),
    child = spawnNode(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
    exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    expect(await childLine(child)).toBe('accepted')
    expect(child.kill('SIGKILL')).toBe(true)
    await exited
    const rows = readFileSync(journal, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(rows.find((row) => row.kind === 'session-open').pid).toBe(child.pid)
    expect(rows.filter((row) => row.kind === 'accepted-before-forward')).toHaveLength(1)
    expect(rows.some((row) => row.kind === 'response' || row.kind === 'session-close')).toBe(false)
    const next = await host({ journal, limits, resumeJournalSha256: sha(readFileSync(journal)) })
    expect(next.control.read().forwarded.generations).toBe(1)
    expect(() => next.control.arm('generation', 'uncertain-crashed-action')).toThrow('ACTION_INVALID')
    expect(() => next.control.arm('generation', 'new-action')).toThrow('CAP_EXHAUSTED')
    expect(next.forward).not.toHaveBeenCalled()
    next.exit()
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
})

it('allows an explicitly mixed action, but keeps generation and trusted-judge physical caps independent', async () => {
  const value = await host({ limits: { generations: 1, judges: 1 } })
  value.control.arm(['generation', 'judge'], 'one-real-evaluation-work')
  await value.electron.net.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(true) })
  for (const judge of [false, true])
    await expect(value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(judge) })).rejects.toThrow('CALL_CAP')
  expect(value.forward).toHaveBeenCalledTimes(2)
  expect(value.control.read().forwarded).toEqual({ generations: 1, judges: 1 })
  value.exit()
})

it('cannot grant judge credit from a protocol substring or user instruction', async () => {
  const value = await host()
  value.control.arm('judge', 'judge-only')
  for (const data of [
    body().replace('ordinary production prompt', 'knowledge-answer-judge-v1'),
    body().replace('ordinary production prompt', 'knowledge-answer-judge-v2'),
    body().replace('SECRET_BODY', 'knowledge-answer-judge-v1'),
    JSON.stringify({ ...JSON.parse(body(true)), tools: { wrong: true } }),
    JSON.stringify({ ...JSON.parse(body(true)), functions: [{ name: 'side-effect' }] })
  ])
    await expect(value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: data })).rejects.toThrow()
  expect(value.forward).not.toHaveBeenCalled()
  await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(true) })
  expect(value.control.read().forwarded).toEqual({ generations: 0, judges: 1 })
  value.exit()
})

it('serializes concurrent admissions at the physical cap', async () => {
  const value = await host({ limits: { generations: 1, judges: 0 } })
  value.control.arm('generation', 'concurrent-retries')
  const outcomes = await Promise.allSettled(
    Array.from({ length: 6 }, () => value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() }))
  )
  expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
  expect(value.forward).toHaveBeenCalledTimes(1)
  expect(value.control.read().forwarded.generations).toBe(1)
  value.exit()
})

it.each(['https://127.0.0.2/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://provider.localhost/v1'] as const)(
  'refuses a loopback provider binding (%s)',
  async (invalid) => {
    await expect(host({ endpoint: invalid })).rejects.toThrow('INVALID_BINDING')
  }
)

it('fails closed on live journal mutation, without leaking a denied request method', async () => {
  const value = await host()
  value.control.arm('generation', 'recorded')
  await expect(value.context.fetch(endpoint + '/chat/completions', { method: 'SECRET_KEY', body: body() })).rejects.toThrow()
  expect(readFileSync(value.journal, 'utf8')).not.toContain('SECRET_KEY')
  appendFileSync(value.journal, '{}\n')
  await expect(value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow('JOURNAL_CHANGED')
  expect(value.forward).not.toHaveBeenCalled()
  expect(() => value.control.read()).toThrow('JOURNAL_CHANGED')
})

it('bounds body inspection and refuses stream-init bodies without consuming them or spending credit', async () => {
  const value = await host(),
    bytes = new TextEncoder().encode(body()),
    source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      }
    })
  value.control.arm('generation', 'recorded')
  await expect(
    value.context.fetch(endpoint + '/chat/completions', {
      method: 'POST',
      body: source,
      duplex: 'half'
    } as RequestInit)
  ).rejects.toThrow('STREAM_INIT_BODY_UNCLASSIFIED')
  expect(source.locked).toBe(false)
  expect((await source.getReader().read()).value).toEqual(bytes)
  await expect(
    value.context.fetch(endpoint + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ ...JSON.parse(body()), large: 'x'.repeat(16 * 1024 * 1024) })
    })
  ).rejects.toThrow('BODY_LIMIT')
  expect(value.control.read()).toMatchObject({ forwarded: { generations: 0, judges: 0 }, denied: 2 })
  expect(value.forward).not.toHaveBeenCalled()
  value.exit()
})

it('treats a returned redirect as a policy denial without misreporting a transport error', async () => {
  const value = await host({ forward: async () => Response.redirect('https://unknown.invalid/', 302) })
  value.control.arm('generation', 'recorded')
  await expect(value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow('REDIRECT_FORBIDDEN')
  expect(value.control.read()).toMatchObject({ forwarded: { generations: 1, judges: 0 }, denied: 1, transportErrors: 0 })
  value.exit()
})

it('cancels pending inspection when an action ends and never forwards it under a later action', async () => {
  const value = await host(),
    source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"model":'))
      }
    })
  value.control.arm('generation', 'old-action')
  const request = new Request(endpoint + '/chat/completions', { method: 'POST', body: source, duplex: 'half' } as RequestInit),
    pending = value.context.fetch(request)
  value.control.disarm()
  value.control.arm('generation', 'new-action')
  await expect(
    Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(new Error('INSPECTION_HUNG')), 500))])
  ).rejects.toThrow(/ACTION_CHANGED|ACTION_ENDED|ABORTED_BEFORE_FORWARD/)
  expect(value.forward).not.toHaveBeenCalled()
  await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  expect(value.forward).toHaveBeenCalledTimes(1)
  void request.body?.cancel()
  value.exit()
})

it.each(['host', 'path', 'query', 'method', 'model', 'purpose', 'unknown-body', 'untrusted-loopback'] as const)(
  'rejects %s without a physical forward',
  async (fault) => {
    const value = await host()
    value.control.arm('generation', 'recorded')
    const url =
      fault === 'host'
        ? 'https://unknown.invalid/v1/chat/completions'
        : fault === 'path'
          ? endpoint + '/responses'
          : fault === 'query'
            ? endpoint + '/chat/completions?key=SECRET_KEY'
            : fault === 'untrusted-loopback'
              ? 'http://127.0.0.1:2345/v1/embeddings'
              : endpoint + '/chat/completions'
    await expect(
      value.context.fetch(url, {
        method: fault === 'method' ? 'PUT' : 'POST',
        body:
          fault === 'model'
            ? body().replace(model, 'another-model')
            : fault === 'purpose'
              ? body(true)
              : fault === 'unknown-body'
                ? '{}'
                : body()
      })
    ).rejects.toThrow()
    expect(value.forward).not.toHaveBeenCalled()
    expect(value.control.read().forwarded).toEqual({ generations: 0, judges: 0 })
    expect(readFileSync(value.journal, 'utf8')).not.toMatch(/SECRET_KEY|SECRET_BODY/)
    value.exit()
  }
)

it('retains consumed credit for transport errors and refuses changed or truncated journal bindings', async () => {
  const value = await host({
    limits: { generations: 1, judges: 0 },
    forward: async () => {
      throw new TypeError('upstream failed SECRET_KEY')
    }
  })
  value.control.arm('generation', 'recorded')
  await expect(value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow()
  expect(value.control.read().forwarded.generations).toBe(1)
  value.exit()
  await expect(
    host({ journal: value.journal, resumeJournalSha256: sha(readFileSync(value.journal)), limits: { generations: 2, judges: 0 } })
  ).rejects.toThrow('BINDING_MISMATCH')
  appendFileSync(value.journal, '{truncated')
  await expect(
    host({ journal: value.journal, resumeJournalSha256: sha(readFileSync(value.journal)), limits: { generations: 1, judges: 0 } })
  ).rejects.toThrow('INCOMPLETE')
})

it('fails before forwarding a pre-aborted request and aborts the armed request on disarm', async () => {
  const value = await host(),
    abort = new AbortController()
  value.control.arm('generation', 'recorded')
  abort.abort()
  await expect(
    value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body(), signal: abort.signal })
  ).rejects.toThrow()
  expect(value.forward).not.toHaveBeenCalled()
  await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
  const signal = value.forward.mock.calls[0][1]!.signal!
  value.control.disarm()
  expect(signal.aborted).toBe(true)
  value.exit()
})

it('binds local embedding only to a pinned actual spawn, preserves spawn args, and retires its origin on exit', async () => {
  const root = directory(),
    binaryPath = join(root, 'llama-server'),
    modelPath = join(root, 'model.gguf')
  writeFileSync(binaryPath, 'owned runtime fixture')
  writeFileSync(modelPath, 'owned model fixture')
  const value = await host({
      localEmbedding: { binaryPath, binarySha256: sha('owned runtime fixture'), modelPath, modelSha256: sha('owned model fixture') }
    }),
    args = ['-m', modelPath, '--embedding', '--host', '127.0.0.1', '--port', '2345'],
    options = { stdio: 'ignore' },
    child = value.childProcess.spawn(binaryPath, args, options)
  expect(value.spawned[0]).toMatchObject({ args: [binaryPath, args, options], receiver: value.childProcess })
  expect(value.spawned[0].child).toBe(child)
  // LlamaServer's first health call precedes the next-tick spawn event.
  await value.context.fetch('http://127.0.0.1:2345/health')
  child.emit('spawn')
  await value.context.fetch('http://127.0.0.1:2345/v1/embeddings', { method: 'POST', body: JSON.stringify({ input: ['query'] }) })
  expect(value.control.read().local.embeddings).toBe(1)
  expect(value.control.read().forwarded).toEqual({ generations: 0, judges: 0 })
  await expect(value.context.fetch('http://127.0.0.1:2345/v1/chat/completions', { method: 'POST', body: body() })).rejects.toThrow()
  Object.assign(child, { exitCode: 0 })
  child.emit('exit', 0)
  await expect(value.context.fetch('http://127.0.0.1:2345/health')).rejects.toThrow()
  value.exit()
})

it.each(['model', 'embedding', 'host', 'port', 'duplicate-port', 'alias-host', 'alias-model', 'changed-binary', 'changed-model'] as const)(
  'never enrolls an unproved local runtime (%s), while passing its original spawn through',
  async (fault) => {
    const root = directory(),
      binaryPath = join(root, 'runtime'),
      modelPath = join(root, 'model'),
      otherModel = join(root, 'other-model')
    writeFileSync(binaryPath, 'runtime')
    writeFileSync(modelPath, 'model')
    writeFileSync(otherModel, 'other')
    const value = await host({ localEmbedding: { binaryPath, binarySha256: sha('runtime'), modelPath, modelSha256: sha('model') } }),
      args = [
        '-m',
        fault === 'model' ? otherModel : modelPath,
        ...(fault === 'embedding' ? [] : ['--embedding']),
        '--host',
        fault === 'host' ? '0.0.0.0' : '127.0.0.1',
        '--port',
        fault === 'port' ? '0' : '2345',
        ...(fault === 'duplicate-port' ? ['--port', '3456'] : []),
        ...(fault === 'alias-host' ? ['--host=0.0.0.0'] : []),
        ...(fault === 'alias-model' ? ['--model', otherModel] : [])
      ],
      options = { stdio: 'ignore' }
    if (fault === 'changed-binary') writeFileSync(binaryPath, 'changed')
    if (fault === 'changed-model') writeFileSync(modelPath, 'changed')
    const child = value.childProcess.spawn(binaryPath, args, options)
    expect(value.spawned[0]).toMatchObject({ args: [binaryPath, args, options] })
    child.emit('spawn')
    await expect(value.context.fetch('http://127.0.0.1:2345/health')).rejects.toThrow()
    expect(value.forward).not.toHaveBeenCalled()
    expect(value.control.read().local.health).toBe(0)
    value.exit()
  }
)

it('refuses incorrect local pins and restores unknown local-input counts across a pinned restart', async () => {
  const root = directory(),
    binaryPath = join(root, 'runtime'),
    modelPath = join(root, 'model'),
    pins = { binaryPath, binarySha256: sha('runtime'), modelPath, modelSha256: sha('model') }
  writeFileSync(binaryPath, 'runtime')
  writeFileSync(modelPath, 'model')
  for (const invalid of [
    { ...pins, binarySha256: sha('wrong') },
    { ...pins, modelSha256: sha('wrong') }
  ])
    await expect(host({ localEmbedding: invalid })).rejects.toThrow('LOCAL_BINDING_INVALID')
  const value = await host({ localEmbedding: pins })
  value.childProcess.spawn(binaryPath, ['-m', modelPath, '--embedding', '--host', '127.0.0.1', '--port', '2345'])
  await expect(value.context.fetch('http://127.0.0.1:2345/v1/embeddings', { method: 'POST', body: '{"input":[7]}' })).rejects.toThrow(
    'LOCAL_INPUT_UNKNOWN'
  )
  await expect(value.context.fetch('http://127.0.0.1:2345/tokenize', { method: 'POST', body: '{}' })).rejects.toThrow('LOCAL_INPUT_UNKNOWN')
  expect(value.control.read().local.unknownInputs).toBe(2)
  value.exit()
  const next = await host({ journal: value.journal, resumeJournalSha256: sha(readFileSync(value.journal)), localEmbedding: pins })
  expect(next.control.read().local.unknownInputs).toBe(2)
  await expect(next.context.fetch('http://127.0.0.1:2345/health')).rejects.toThrow()
  expect(next.forward).not.toHaveBeenCalled()
  next.exit()
})

it('counts props independently and resumes both journals without props rows and journals with props rows', async () => {
  const root = directory(),
    binaryPath = join(root, 'runtime'),
    modelPath = join(root, 'model'),
    pins = { binaryPath, binarySha256: sha('runtime'), modelPath, modelSha256: sha('model') },
    args = ['-m', modelPath, '--embedding', '--host', '127.0.0.1', '--port', '2345']
  writeFileSync(binaryPath, 'runtime')
  writeFileSync(modelPath, 'model')
  const value = await host({ localEmbedding: pins })
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(value.context.fetch('http://127.0.0.1:2345/props')).rejects.toThrow('URL_FORBIDDEN')
  value.childProcess.spawn(binaryPath, args)
  await value.context.fetch('http://127.0.0.1:2345/health')
  value.exit()
  const previous = readFileSync(value.journal)
  expect(previous.toString()).not.toContain('"operation":"props"')
  const next = await host({ journal: value.journal, resumeJournalSha256: sha(previous), localEmbedding: pins })
  expect(next.control.read().denied).toBe(2)
  expect(next.control.read().local).toEqual({ health: 1, props: 0, models: 0, tokens: 0, embeddings: 0, inputs: 0, unknownInputs: 0 })
  const child = next.childProcess.spawn(binaryPath, args)
  expect(await next.context.fetch('http://127.0.0.1:2345/props')).toBe(next.response)
  expect(next.control.read().local).toEqual({ health: 1, props: 1, models: 0, tokens: 0, embeddings: 0, inputs: 0, unknownInputs: 0 })
  expect(next.control.read().forwarded).toEqual({ generations: 0, judges: 0 })
  next.exit()
  const updated = readFileSync(value.journal),
    records = updated
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  expect(updated.subarray(0, previous.length)).toEqual(previous)
  expect(records.find((row) => row.kind === 'local-before-forward' && row.operation === 'props')).toMatchObject({
    method: 'GET',
    inputs: 0,
    pid: child.pid
  })
  const resumed = await host({ journal: value.journal, resumeJournalSha256: sha(updated), localEmbedding: pins })
  expect(resumed.control.read().denied).toBe(2)
  expect(resumed.control.read().local).toEqual({ health: 1, props: 1, models: 0, tokens: 0, embeddings: 0, inputs: 0, unknownInputs: 0 })
  // Replaying counters does not enroll the previous owner's local child.
  await expect(resumed.context.fetch('http://127.0.0.1:2345/props')).rejects.toThrow('URL_FORBIDDEN')
  expect(resumed.forward).not.toHaveBeenCalled()
  resumed.exit()
})

it('admits props only as a clean GET on the currently proved live child origin', async () => {
  const root = directory(),
    binaryPath = join(root, 'runtime'),
    modelPath = join(root, 'model')
  writeFileSync(binaryPath, 'runtime')
  writeFileSync(modelPath, 'model')
  const value = await host({ localEmbedding: { binaryPath, binarySha256: sha('runtime'), modelPath, modelSha256: sha('model') } }),
    origin = 'http://127.0.0.1:2345'
  await expect(value.context.fetch(origin + '/props')).rejects.toThrow('URL_FORBIDDEN')
  const child = value.childProcess.spawn(binaryPath, ['-m', modelPath, '--embedding', '--host', '127.0.0.1', '--port', '2345'])
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])
    await expect(value.context.fetch(origin + '/props', { method })).rejects.toThrow('URL_FORBIDDEN')
  for (const url of [
    origin + '/props?key=SECRET_KEY',
    origin + '/props#SECRET_KEY',
    'http://SECRET_KEY@127.0.0.1:2345/props',
    'http://:SECRET_KEY@127.0.0.1:2345/props',
    'http://127.0.0.1:2346/props',
    origin + '/props/'
  ])
    await expect(value.context.fetch(url)).rejects.toThrow('URL_FORBIDDEN')
  Object.assign(child, { signalCode: 'SIGTERM' })
  await expect(value.context.fetch(origin + '/props')).rejects.toThrow('URL_FORBIDDEN')
  child.emit('exit', null, 'SIGTERM')
  await expect(value.context.fetch(origin + '/props')).rejects.toThrow('URL_FORBIDDEN')
  expect(value.forward).not.toHaveBeenCalled()
  expect(value.control.read().local.props).toBe(0)
  expect(readFileSync(value.journal, 'utf8')).not.toContain('SECRET_KEY')
  value.exit()
})

it('observes a real ordinary Node child PID, preserves real localhost responses, and retires on its actual exit', async () => {
  const reservation = createServer()
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('OWNED_LOOPBACK_REQUIRED')
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  const root = directory(),
    binaryPath = process.execPath,
    modelPath = join(root, 'owned-model.txt'),
    script = [
      "const http = require('node:http')",
      'const argv = process.argv.slice(1)',
      'http.createServer(async (request, response) => {',
      "  let body = ''",
      '  for await (const part of request) body += part',
      "  response.writeHead(200, { 'content-type': 'text/plain' })",
      "  response.end(request.url === '/health' ? 'owned-child-healthy' : request.url === '/props' ? '{\"default_generation_settings\":{\"n_ctx\":8192},\"total_slots\":4}' : body)",
      "}).listen(Number(argv[argv.indexOf('--port') + 1]), '127.0.0.1', () => {",
      "  process.stdout.write('ready:' + process.pid + '\\n')",
      '})',
      ''
    ].join('\n'),
    pins = { binaryPath, binarySha256: sha(readFileSync(binaryPath)), modelPath, modelSha256: sha('owned model fixture') }
  writeFileSync(modelPath, 'owned model fixture')
  const value = await host({
      localEmbedding: pins,
      // The guard's original spawn receives unchanged llama-shaped args. This
      // fixture adapter starts ordinary Node, never a model runtime.
      spawn: (command, args, options) =>
        spawnNode(command as string, ['-e', script, '--', ...(args as string[])], options as Parameters<typeof spawnNode>[2]),
      forward: globalThis.fetch.bind(globalThis)
    }),
    args = ['-m', modelPath, '--embedding', '--host', '127.0.0.1', '--port', String(address.port)],
    options = { stdio: ['ignore', 'pipe', 'pipe'] },
    child = value.childProcess.spawn(binaryPath, args, options),
    exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    expect(await childLine(child)).toBe('ready:' + child.pid)
    expect(value.spawned[0]).toMatchObject({ args: [binaryPath, args, options], receiver: value.childProcess, child })
    const origin = 'http://127.0.0.1:' + address.port
    expect(await (await value.context.fetch(origin + '/health')).text()).toBe('owned-child-healthy')
    await value.context.fetch(origin + '/v1/models')
    const props = await value.context.fetch(origin + '/props', { headers: { Connection: 'close' } })
    expect(props.bodyUsed).toBe(false)
    expect(await props.json()).toEqual({ default_generation_settings: { n_ctx: 8192 }, total_slots: 4 })
    const tokenInput = JSON.stringify({ content: 'tokenize actual bytes' })
    expect(await (await value.context.fetch(origin + '/tokenize', { method: 'POST', body: tokenInput })).text()).toBe(tokenInput)
    const input = JSON.stringify({ input: ['真实请求', 'second input'] }),
      response = await value.context.fetch(origin + '/v1/embeddings', { method: 'POST', body: input })
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe(input)
    expect(value.control.read().local).toEqual({ health: 1, props: 1, models: 1, tokens: 1, embeddings: 1, inputs: 2, unknownInputs: 0 })
    expect(value.control.read().forwarded).toEqual({ generations: 0, judges: 0 })
    child.kill('SIGTERM')
    await exited
    await expect(value.context.fetch(origin + '/health')).rejects.toThrow()
    await expect(value.context.fetch(origin + '/props')).rejects.toThrow('URL_FORBIDDEN')
    const rows = readFileSync(value.journal, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      events = rows.filter((row) => ['local-runtime', 'local-runtime-spawn', 'local-runtime-exit'].includes(row.kind))
    expect(events.map((row) => row.kind)).toEqual(['local-runtime', 'local-runtime-spawn', 'local-runtime-exit'])
    expect(events.every((row) => row.pid === child.pid)).toBe(true)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
    value.exit()
  }
})

it('conserves the actual body and actual streamed response through a controlled localhost transport, without following redirects', async () => {
  const received: string[] = [],
    server = createServer(async (request, response) => {
      let bytes = ''
      for await (const part of request) bytes += part
      received.push(bytes)
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/should-not-follow' })
        response.end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.write('upstream ')
      response.end(bytes)
    })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('OWNED_LOOPBACK_REQUIRED')
  try {
    const native = globalThis.fetch.bind(globalThis),
      value = await host({
        forward: (request, init) => {
          const target = 'http://127.0.0.1:' + address.port + '/actual'
          if (request instanceof Request) {
            expect(request.bodyUsed).toBe(false)
            return native(
              new Request(target, {
                method: request.method,
                body: request.body,
                headers: request.headers,
                signal: request.signal,
                duplex: 'half'
              } as RequestInit),
              init
            )
          }
          return native(target, init)
        }
      })
    value.control.arm('generation', 'recorded-real-transport')
    const response = await value.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe('upstream ' + body())
    const original = new Request(endpoint + '/chat/completions', { method: 'POST', body: body() }),
      protocolResponse = await value.protocols.get('https')!(original)
    expect(protocolResponse.bodyUsed).toBe(false)
    expect(await protocolResponse.text()).toBe('upstream ' + body())
    expect(received).toEqual([body(), body()])
    value.exit()
    const redirect = await host({ forward: (request, init) => native(`http://127.0.0.1:${address.port}/redirect`, init) })
    redirect.control.arm('generation', 'recorded-redirect')
    await expect(redirect.context.fetch(endpoint + '/chat/completions', { method: 'POST', body: body() })).rejects.toThrow()
    expect(received).toHaveLength(3)
    expect(redirect.control.read().forwarded.generations).toBe(1)
    redirect.exit()
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
