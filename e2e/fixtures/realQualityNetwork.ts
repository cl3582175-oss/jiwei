import { createHash } from 'node:crypto'
import type { ElectronApplication } from '@playwright/test'
import { prepareIndependentJudgeInput } from '../../src/main/services/knowledgeHealth/judgeInput'
import { INDEPENDENT_JUDGE_INPUT_CONTRACT } from '../../src/main/services/knowledgeHealth/judgeReferenceContract'

export type RealQualityPurpose = 'generation' | 'judge'
export type RealQualityNetworkContinuation = {
  parent: {
    journal: string
    bytes: number
    sha256: string
    bindingHash: string
    forwarded: { generations: number; judges: number }
  }
  authorization: { path: string; sha256: string }
}
export type RealQualityNetworkInput = {
  journal: string
  endpoint: string
  model: string
  limits: { generations: number; judges: number }
  /** Required for every existing journal; omitted only on its first launch. */
  resumeJournalSha256?: string
  /** A sealed historical journal may be observed by a newer build solely for
   * local preparation. An existing child retains its exact continuation and
   * inherited counters; this mode cannot create a child or arm any send. */
  preparationOnly?: { bindingHash: string; forwarded: { generations: number; judges: number } }
  /** Paid v2 successor. One authorization SHA owns one child in the approved
   * review packet's canonical directory; copied input paths grant no credit.
   * Its counters and used actions include the closed parent.
   * Main/caller must also retain the original USD usage baseline and holds. */
  continuation?: RealQualityNetworkContinuation
  /** Keep limits and continuation at their legacy values. Only an explicit,
   * immutable receipt can append one amendment to that exact existing child. */
  callLimitAmendment?: { authorization: { path: string; sha256: string } }
  localEmbedding?: { binaryPath: string; binarySha256: string; modelPath: string; modelSha256: string }
}
export type RealQualityNetworkState = {
  bindingHash: string
  attempts: number
  denied: number
  optionalCapabilityInvocationsRejected: number
  /** Cumulative paid credit, including the pinned parent. Other diagnostic
   * counters describe this journal; historical failures remain in the parent. */
  forwarded: { generations: number; judges: number }
  local: { health: number; props: number; models: number; tokens: number; embeddings: number; inputs: number; unknownInputs: number }
  /** Headers received; stream completion is observed by the SDK/Main caller. */
  responses: number
  transportErrors: number
  armed: { purposes: RealQualityPurpose[]; actionHash: string } | null
  closed: boolean
  journalSha256: string
}
export type RealQualityNetworkController = {
  arm(purposes: RealQualityPurpose | readonly RealQualityPurpose[], actionId: string): void
  disarm(): void
  read(): RealQualityNetworkState
}

/** Inspector evaluation can reenter synchronous FS work inside record(). Let
 * that frame finish before the original strict read runs on Main's event loop.
 * This is neither a cached snapshot nor a retry of JOURNAL_CHANGED. */
export async function readRealQualityNetworkStable(application: Pick<ElectronApplication, 'evaluate'>): Promise<RealQualityNetworkState> {
  return application.evaluate(
    () =>
      new Promise<RealQualityNetworkState>((resolve, reject) => {
        setImmediate(() => {
          try {
            resolve((globalThis as unknown as { __realQualityNetwork: RealQualityNetworkController }).__realQualityNetwork.read())
          } catch (error) {
            reject(error)
          }
        })
      })
  )
}
type Bindings = {
  app: { whenReady(): Promise<unknown> }
  ipcMain: { handle(channel: string, listener: (...args: unknown[]) => unknown): void }
  net: { fetch: typeof fetch }
  session: { defaultSession: { protocol: { handle(scheme: string, handler: (request: Request) => Promise<Response>): void } } }
}

/** Pre-Main boundary for the actual SDK fetches and default Chromium session.
 * Not an OS firewall for arbitrary Node sockets or utility-process networking.
 * Saved-provider owner identity and USD budgets stay with Main and its caller. */
function install(electron: Bindings, input: RealQualityNetworkInput & { judgeSystemSha256: string; judgeInputContract: string }) {
  const fs = process.getBuiltinModule('node:fs'),
    path = process.getBuiltinModule('node:path'),
    crypto = process.getBuiltinModule('node:crypto'),
    buffers = process.getBuiltinModule('node:buffer').Buffer,
    childProcess = process.getBuiltinModule('node:child_process'),
    digest = (bytes: string | Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex'),
    same = process.getBuiltinModule('node:util').isDeepStrictEqual,
    hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
    host = globalThis as unknown as { __realQualityNetwork?: RealQualityNetworkController },
    provider = new URL(input.endpoint),
    localHost = (url: URL) => ['127.0.0.1', '[::1]'].includes(url.hostname),
    purposes = ['generation', 'judge'] as const,
    maxBodyBytes = 16 * 1024 * 1024
  if (
    host.__realQualityNetwork ||
    !path.isAbsolute(input.journal) ||
    provider.protocol !== 'https:' ||
    /^(?:127\.|0\.0\.0\.0$|\[(?:::1|::|::ffff:7f[0-9a-f]{2}:[0-9a-f]+)\]$)/.test(provider.hostname) ||
    /(?:^|\.)localhost\.?$/.test(provider.hostname) ||
    provider.username ||
    provider.password ||
    provider.search ||
    provider.hash ||
    !input.model ||
    !hex(input.judgeSystemSha256) ||
    !Number.isSafeInteger(input.limits.generations) ||
    input.limits.generations < 0 ||
    !Number.isSafeInteger(input.limits.judges) ||
    input.limits.judges < 0 ||
    input.limits.generations + input.limits.judges < 1 ||
    (input.resumeJournalSha256 !== undefined && !hex(input.resumeJournalSha256)) ||
    (input.preparationOnly !== undefined &&
      (!input.resumeJournalSha256 ||
        !hex(input.preparationOnly.bindingHash) ||
        ![input.preparationOnly.forwarded.generations, input.preparationOnly.forwarded.judges].every(
          (n) => Number.isSafeInteger(n) && n >= 0
        )))
  )
    throw new Error('REAL_QUALITY_INVALID_BINDING')
  const continuation = input.continuation,
    amendmentInput = input.callLimitAmendment
  if (
    continuation !== undefined &&
    (!continuation ||
      (input.preparationOnly !== undefined && !fs.existsSync(input.journal)) ||
      !continuation.parent ||
      !path.isAbsolute(continuation.parent.journal) ||
      !Number.isSafeInteger(continuation.parent.bytes) ||
      continuation.parent.bytes < 1 ||
      !hex(continuation.parent.sha256) ||
      !hex(continuation.parent.bindingHash) ||
      !continuation.parent.forwarded ||
      ![continuation.parent.forwarded.generations, continuation.parent.forwarded.judges].every(
        (count) => Number.isSafeInteger(count) && count >= 0
      ) ||
      !continuation.authorization ||
      !path.isAbsolute(continuation.authorization.path) ||
      !hex(continuation.authorization.sha256))
  )
    throw new Error('REAL_QUALITY_CONTINUATION_INVALID')
  if (
    amendmentInput !== undefined &&
    (!amendmentInput ||
      !continuation ||
      input.preparationOnly ||
      !input.resumeJournalSha256 ||
      Object.keys(amendmentInput).length !== 1 ||
      !amendmentInput.authorization ||
      Object.keys(amendmentInput.authorization).sort().join() !== 'path,sha256' ||
      typeof amendmentInput.authorization.path !== 'string' ||
      !path.isAbsolute(amendmentInput.authorization.path) ||
      !hex(amendmentInput.authorization.sha256) ||
      !fs.existsSync(input.journal))
  )
    throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_INVALID')
  const known = new Set([
    'binding',
    'session-open',
    'session-close',
    'arm',
    'disarm',
    'attempt',
    'denied',
    'optional-capability',
    'accepted-before-forward',
    'local-before-forward',
    'response',
    'transport-error',
    'local-runtime',
    'local-runtime-spawn',
    'local-runtime-exit',
    'call-limit-amendment'
  ])
  const pinned = (pin: { path: string; sha256: string; bytes?: number }, label: string, immutable = false) => {
    try {
      const stat = fs.lstatSync(pin.path)
      if (!stat.isFile() || stat.isSymbolicLink() || (immutable && (stat.mode & 0o222) !== 0)) throw new Error()
      const file = fs.openSync(pin.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const before = fs.fstatSync(file),
          bytes = fs.readFileSync(file),
          after = fs.fstatSync(file),
          current = fs.lstatSync(pin.path)
        if (
          !current.isFile() ||
          current.isSymbolicLink() ||
          (immutable && ((before.mode | after.mode | current.mode) & 0o222) !== 0) ||
          before.dev !== current.dev ||
          before.ino !== current.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs ||
          bytes.length !== before.size ||
          (pin.bytes !== undefined && bytes.length !== pin.bytes) ||
          digest(bytes) !== pin.sha256
        )
          throw new Error()
        return { bytes, canonical: fs.realpathSync(pin.path) }
      } finally {
        fs.closeSync(file)
      }
    } catch {
      throw new Error('REAL_QUALITY_CONTINUATION_' + label + '_CHANGED')
    }
  }
  let reviewPacketPin: { path: string; sha256: string } | null = null
  const readParent = () =>
      pinned({ path: continuation!.parent.journal, bytes: continuation!.parent.bytes, sha256: continuation!.parent.sha256 }, 'PARENT'),
    readAuthorization = () => pinned(continuation!.authorization, 'AUTHORIZATION', true),
    readReviewPacket = () => pinned(reviewPacketPin!, 'REVIEW_PACKET'),
    inherited = (() => {
      if (!continuation) return null
      const parent = readParent(),
        authorization = readAuthorization(),
        counts = { generations: 9, judges: 4 },
        matches = (value: unknown, expected: typeof counts) => {
          const row = value as Partial<typeof counts> | null
          return !!row && row.generations === expected.generations && row.judges === expected.judges
        }
      let approval: Record<string, unknown>
      try {
        approval = JSON.parse(authorization.bytes.toString('utf8'))
      } catch {
        throw new Error('REAL_QUALITY_CONTINUATION_AUTHORIZATION_REQUIRED')
      }
      if (
        !approval ||
        approval.kind !== 'next-study-explicit-user-authorization' ||
        approval.approved !== true ||
        !matches(approval.cumulativeCallLimits, { generations: 28, judges: 10 }) ||
        !matches(input.limits, { generations: 28, judges: 10 }) ||
        approval.maximumControlledTotalUsd !== 32 ||
        !matches(approval.historicalForwardedRetained, counts) ||
        !matches(continuation.parent.forwarded, counts) ||
        !matches(approval.maximumAdditionalCalls, { generations: 19, judges: 6 }) ||
        input.judgeInputContract !== 'independent-original-context-v2' ||
        approval.judgeInputContract !== input.judgeInputContract
      )
        throw new Error('REAL_QUALITY_CONTINUATION_AUTHORIZATION_REQUIRED')
      const approvedReview = approval.reviewPacket as { path?: unknown; sha256?: unknown } | null
      if (
        !approvedReview ||
        typeof approvedReview.path !== 'string' ||
        !path.isAbsolute(approvedReview.path) ||
        !hex(approvedReview.sha256)
      )
        throw new Error('REAL_QUALITY_CONTINUATION_AUTHORIZATION_REQUIRED')
      reviewPacketPin = { path: approvedReview.path, sha256: approvedReview.sha256 }
      // The approved JSON embeds this immutable pin. Moving/copying that JSON
      // or its parent journal cannot select a new counter namespace.
      const review = readReviewPacket(),
        expectedChild = path.join(
          path.dirname(review.canonical),
          'real-quality-continuation-' + continuation.authorization.sha256 + '.jsonl'
        )
      const child = path.join(fs.realpathSync(path.dirname(input.journal)), path.basename(input.journal))
      if (child !== expectedChild) throw new Error('REAL_QUALITY_CONTINUATION_JOURNAL_REQUIRED')
      let rows: Record<string, unknown>[]
      try {
        if (parent.bytes.at(-1) !== 10) throw new Error()
        rows = parent.bytes
          .toString('utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      } catch {
        throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
      }
      const actions = new Set<string>(),
        forwarded = { generations: 0, judges: 0 }
      let owner: { sessionId: string; pid: number; closed: boolean } | null = null,
        armed: { hash: string; purposes: RealQualityPurpose[] } | null = null
      for (const [index, row] of rows.entries()) {
        if (
          !row ||
          row.n !== index ||
          row.bindingHash !== continuation.parent.bindingHash ||
          !known.has(String(row.kind)) ||
          row.kind === 'call-limit-amendment' ||
          (index === 0 ? row.kind !== 'binding' || Object.hasOwn(row, 'continuation') : row.kind === 'binding')
        )
          throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
        if (row.kind === 'session-open') {
          if (!Number.isSafeInteger(row.pid) || Number(row.pid) < 1 || typeof row.sessionId !== 'string')
            throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
          owner = { sessionId: row.sessionId, pid: Number(row.pid), closed: false }
          armed = null
        } else if (row.kind !== 'binding' && (!owner || owner.closed || row.sessionId !== owner.sessionId))
          throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
        if (row.kind === 'arm') {
          if (
            armed ||
            !hex(row.actionHash) ||
            actions.has(row.actionHash) ||
            !Array.isArray(row.purposes) ||
            !row.purposes.length ||
            new Set(row.purposes).size !== row.purposes.length ||
            row.purposes.some((purpose) => !purposes.includes(purpose as RealQualityPurpose))
          )
            throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
          actions.add(row.actionHash)
          armed = { hash: row.actionHash, purposes: row.purposes as RealQualityPurpose[] }
        }
        if (row.kind === 'accepted-before-forward') {
          if (
            !armed ||
            row.actionHash !== armed.hash ||
            !purposes.includes(row.purpose as RealQualityPurpose) ||
            !armed.purposes.includes(row.purpose as RealQualityPurpose) ||
            !hex(row.bodyHash)
          )
            throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
          forwarded[row.purpose === 'generation' ? 'generations' : 'judges']++
        }
        if (row.kind === 'disarm') {
          if (!armed || row.actionHash !== armed.hash) throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
          armed = null
        }
        if (row.kind === 'session-close' && owner) {
          if (armed || row.pid !== owner.pid) throw new Error('REAL_QUALITY_CONTINUATION_HISTORY_INVALID')
          owner.closed = true
        }
      }
      if (!owner?.closed || rows.at(-1)?.kind !== 'session-close') throw new Error('REAL_QUALITY_CONTINUATION_PARENT_NOT_CLOSED')
      if (!matches(forwarded, counts)) throw new Error('REAL_QUALITY_CONTINUATION_COUNTERS_CHANGED')
      return { actions: [...actions], forwarded }
    })()
  const endpoint = provider.href.replace(/\/+$/, ''),
    inference = endpoint + '/chat/completions',
    attestedFile = (file: string, expected: string) => {
      if (!path.isAbsolute(file) || !hex(expected)) throw new Error('REAL_QUALITY_LOCAL_BINDING_INVALID')
      const canonical = fs.realpathSync(file),
        fileFd = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const before = fs.fstatSync(fileFd),
          hash = crypto.createHash('sha256'),
          chunk = buffers.alloc(1024 * 1024)
        let size = 0,
          count: number
        if (!before.isFile()) throw new Error('REAL_QUALITY_LOCAL_BINDING_INVALID')
        while ((count = fs.readSync(fileFd, chunk, 0, chunk.length, null))) {
          hash.update(chunk.subarray(0, count))
          size += count
        }
        const after = fs.fstatSync(fileFd),
          current = fs.statSync(canonical)
        if (
          before.dev !== current.dev ||
          before.ino !== current.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs ||
          size !== before.size ||
          hash.digest('hex') !== expected
        )
          throw new Error('REAL_QUALITY_LOCAL_BINDING_INVALID')
        return canonical
      } finally {
        fs.closeSync(fileFd)
      }
    },
    localBinding = input.localEmbedding
      ? {
          binaryPath: attestedFile(input.localEmbedding.binaryPath, input.localEmbedding.binarySha256),
          binarySha256: input.localEmbedding.binarySha256,
          modelPath: attestedFile(input.localEmbedding.modelPath, input.localEmbedding.modelSha256),
          modelSha256: input.localEmbedding.modelSha256
        }
      : null,
    bindingHash =
      input.preparationOnly?.bindingHash ??
      digest(
        JSON.stringify({
          version: 1,
          endpoint,
          model: input.model,
          limits: input.limits,
          judgeSystemSha256: input.judgeSystemSha256,
          localEmbedding: localBinding,
          ...(continuation ? { continuation } : {})
        })
      ),
    sessionId = crypto.randomUUID(),
    state: RealQualityNetworkState = {
      bindingHash,
      attempts: 0,
      denied: 0,
      optionalCapabilityInvocationsRejected: 0,
      forwarded: inherited ? { ...inherited.forwarded } : { generations: 0, judges: 0 },
      local: { health: 0, props: 0, models: 0, tokens: 0, embeddings: 0, inputs: 0, unknownInputs: 0 },
      responses: 0,
      transportErrors: 0,
      armed: null,
      closed: false,
      journalSha256: ''
    },
    actions = new Set<string>(inherited?.actions),
    existed = fs.existsSync(input.journal)
  const amendment = (() => {
      if (!amendmentInput) return null
      const authorization = { ...amendmentInput.authorization },
        bytes = pinned(authorization, 'AMENDMENT_AUTHORIZATION', true).bytes,
        exact = (value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> =>
          !!value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          required.every((key) => Object.hasOwn(value, key)) &&
          Object.keys(value).every((key) => required.includes(key) || optional.includes(key)),
        pin = (value: unknown): value is { path: string; sha256: string } =>
          exact(value, ['path', 'sha256']) && typeof value.path === 'string' && path.isAbsolute(value.path) && hex(value.sha256)
      let approval: unknown
      try {
        approval = JSON.parse(bytes.toString('utf8'))
      } catch {
        throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_INVALID')
      }
      if (
        !exact(
          approval,
          [
            'kind',
            'approved',
            'userAnswer',
            'priorAuthorization',
            'priorLimits',
            'cumulativeCallLimits',
            'maximumControlledTotalUsd',
            'historicalForwardedRetained',
            'maximumAdditionalCalls',
            'childPrefix',
            'reviewPacket',
            'proposal'
          ],
          ['questionItemId', 'recordedAt']
        ) ||
        approval.kind !== 'explicit-t074-technical-trial-authorization' ||
        approval.approved !== true ||
        typeof approval.userAnswer !== 'string' ||
        !approval.userAnswer.trim() ||
        ['questionItemId', 'recordedAt'].some(
          (key) => Object.hasOwn(approval, key) && (typeof approval[key] !== 'string' || !(approval[key] as string).trim())
        ) ||
        !same(approval.priorAuthorization, continuation!.authorization) ||
        !same(approval.priorLimits, { generations: 28, judges: 10 }) ||
        !same(approval.cumulativeCallLimits, { generations: 28, judges: 14 }) ||
        approval.maximumControlledTotalUsd !== 32 ||
        !same(approval.historicalForwardedRetained, { generations: 16, judges: 8 }) ||
        !same(approval.maximumAdditionalCalls, { generations: 12, judges: 6 }) ||
        !exact(approval.childPrefix, ['journal', 'bytes', 'sha256', 'bindingHash', 'forwarded']) ||
        approval.childPrefix.journal !== fs.realpathSync(input.journal) ||
        !Number.isSafeInteger(approval.childPrefix.bytes) ||
        Number(approval.childPrefix.bytes) < 1 ||
        !hex(approval.childPrefix.sha256) ||
        approval.childPrefix.bindingHash !== bindingHash ||
        !same(approval.childPrefix.forwarded, { generations: 16, judges: 8 }) ||
        !pin(approval.reviewPacket) ||
        !pin(approval.proposal)
      )
        throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_INVALID')
      const childPrefix = approval.childPrefix as {
          journal: string
          bytes: number
          sha256: string
          bindingHash: string
          forwarded: { generations: number; judges: number }
        },
        reviewPacket = { ...approval.reviewPacket },
        proposal = { ...approval.proposal },
        effectiveLimits = { generations: 28, judges: 14 },
        marker = {
          authorization,
          priorAuthorization: continuation!.authorization,
          childPrefix,
          reviewPacket,
          proposal,
          priorLimits: { generations: 28, judges: 10 },
          effectiveLimits,
          maximumControlledTotalUsd: 32
        }
      pinned(reviewPacket, 'AMENDMENT_REVIEW_PACKET')
      pinned(proposal, 'AMENDMENT_PROPOSAL')
      return { authorization, childPrefix, reviewPacket, proposal, effectiveLimits, marker }
    })(),
    effectiveLimits = amendment?.effectiveLimits ?? input.limits
  if (existed !== (input.resumeJournalSha256 !== undefined)) throw new Error('REAL_QUALITY_JOURNAL_PIN_MISMATCH')
  const fd = fs.openSync(
      input.journal,
      existed
        ? fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW
        : fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600
    ),
    identity = fs.fstatSync(fd)
  let sequence = 0,
    expectedBytes = 0,
    ready = false,
    poisoned = false,
    action: { purposes: RealQualityPurpose[]; hash: string; abort: AbortController } | null = null
  const failClosed = () => {
      poisoned = true
      action?.abort.abort(new Error('REAL_QUALITY_BOUNDARY_CLOSED'))
    },
    journalBytes = () => {
      if (continuation) {
        readParent()
        readAuthorization()
        readReviewPacket()
      }
      if (amendment) {
        pinned(amendment.authorization, 'AMENDMENT_AUTHORIZATION', true)
        pinned(amendment.reviewPacket, 'AMENDMENT_REVIEW_PACKET')
        pinned(amendment.proposal, 'AMENDMENT_PROPOSAL')
      }
      const stat = fs.lstatSync(input.journal)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino)
        throw new Error('REAL_QUALITY_JOURNAL_CHANGED')
      const bytes = fs.readFileSync(input.journal)
      if (
        amendment &&
        (bytes.length < amendment.childPrefix.bytes ||
          bytes[amendment.childPrefix.bytes - 1] !== 10 ||
          digest(bytes.subarray(0, amendment.childPrefix.bytes)) !== amendment.childPrefix.sha256)
      )
        throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_PREFIX_CHANGED')
      return bytes
    },
    record = (kind: string, value: Record<string, unknown> = {}) => {
      try {
        const before = journalBytes()
        if (poisoned || before.length !== expectedBytes || digest(before) !== state.journalSha256)
          throw new Error('REAL_QUALITY_JOURNAL_CHANGED')
        fs.appendFileSync(fd, JSON.stringify({ n: sequence++, bindingHash, sessionId, kind, ...value }) + '\n')
        fs.fsyncSync(fd)
        const after = journalBytes()
        expectedBytes = after.length
        state.journalSha256 = digest(after)
      } catch (error) {
        failClosed()
        throw error
      }
    }
  try {
    const previous = journalBytes()
    if ((existed && !previous.length) || (input.resumeJournalSha256 && digest(previous) !== input.resumeJournalSha256))
      throw new Error('REAL_QUALITY_JOURNAL_PIN_MISMATCH')
    if (previous.length && previous.at(-1) !== 10) throw new Error('REAL_QUALITY_JOURNAL_INCOMPLETE')
    let owner: { pid: number; sessionId: string; closed: boolean } | null = null,
      replayAction: { hash: string; purposes: RealQualityPurpose[] } | null = null,
      amendmentSeen = false
    const prefixRows = amendment ? previous.subarray(0, amendment.childPrefix.bytes).toString().split('\n').length - 1 : -1
    const retireOwner = () => {
      if (!owner || owner.closed) return
      try {
        process.kill(owner.pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        owner.closed = true
      }
      if (!owner.closed) throw new Error('REAL_QUALITY_JOURNAL_OWNER_ACTIVE')
    }
    const rows = previous.length
      ? previous
          .toString()
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
    for (const [index, row] of rows.entries()) {
      if (
        row.n !== index ||
        row.bindingHash !== bindingHash ||
        !known.has(String(row.kind)) ||
        (index === 0 && JSON.stringify(row.continuation ?? null) !== JSON.stringify(continuation ?? null)) ||
        (index === 0 ? row.kind !== 'binding' : row.kind === 'binding')
      )
        throw new Error('REAL_QUALITY_JOURNAL_BINDING_MISMATCH')
      if (row.kind === 'call-limit-amendment') {
        if (!amendment) throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_REQUIRED')
        const { n: _n, bindingHash: _bindingHash, sessionId: markerSession, kind: _kind, ...marker } = row
        if (
          amendmentSeen ||
          index !== prefixRows ||
          !owner?.closed ||
          replayAction ||
          typeof markerSession !== 'string' ||
          !same(marker, amendment.marker) ||
          !same(state.forwarded, amendment.childPrefix.forwarded)
        )
          throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_HISTORY_INVALID')
        amendmentSeen = true
        continue
      }
      if (row.kind === 'session-open') {
        if (!Number.isInteger(row.pid) || Number(row.pid) < 1 || typeof row.sessionId !== 'string')
          throw new Error('REAL_QUALITY_JOURNAL_INVALID_OWNER')
        retireOwner()
        owner = { pid: Number(row.pid), sessionId: row.sessionId, closed: false }
        replayAction = null
      } else if (row.kind !== 'binding' && (!owner || owner.closed || row.sessionId !== owner.sessionId))
        throw new Error('REAL_QUALITY_JOURNAL_INVALID_OWNER')
      if (row.kind === 'session-close' && owner) {
        if (replayAction || row.pid !== owner.pid) throw new Error('REAL_QUALITY_JOURNAL_INVALID_OWNER')
        owner.closed = true
      }
      if (row.kind === 'arm') {
        if (
          replayAction ||
          !hex(row.actionHash) ||
          actions.has(row.actionHash) ||
          !Array.isArray(row.purposes) ||
          !row.purposes.length ||
          new Set(row.purposes).size !== row.purposes.length ||
          row.purposes.some((purpose) => !purposes.includes(purpose as RealQualityPurpose))
        )
          throw new Error('REAL_QUALITY_JOURNAL_INVALID_ACTION')
        actions.add(row.actionHash)
        replayAction = { hash: row.actionHash, purposes: row.purposes as RealQualityPurpose[] }
      }
      if (row.kind === 'disarm') {
        if (!replayAction || row.actionHash !== replayAction.hash) throw new Error('REAL_QUALITY_JOURNAL_INVALID_ACTION')
        replayAction = null
      }
      if (row.kind === 'attempt') state.attempts++
      if (row.kind === 'denied') {
        state.denied++
        if (row.reason === 'LOCAL_INPUT_UNKNOWN') state.local.unknownInputs++
      }
      if (row.kind === 'optional-capability') {
        if (
          row.capability !== 'today:briefing' ||
          row.reasonCode !== 'REAL_QUALITY_OPTIONAL_BRIEFING_DISABLED' ||
          (row.senderId !== null && (!Number.isSafeInteger(row.senderId) || Number(row.senderId) < 1))
        )
          throw new Error('REAL_QUALITY_JOURNAL_INVALID_OPTIONAL_CAPABILITY')
        state.optionalCapabilityInvocationsRejected++
      }
      if (row.kind === 'accepted-before-forward') {
        if (
          !replayAction ||
          row.actionHash !== replayAction.hash ||
          !purposes.includes(row.purpose as RealQualityPurpose) ||
          !replayAction.purposes.includes(row.purpose as RealQualityPurpose) ||
          !hex(row.bodyHash)
        )
          throw new Error('REAL_QUALITY_JOURNAL_INVALID_SEND')
        state.forwarded[row.purpose === 'generation' ? 'generations' : 'judges']++
        const replayLimits = amendmentSeen ? effectiveLimits : input.limits
        if (state.forwarded.generations > replayLimits.generations || state.forwarded.judges > replayLimits.judges)
          throw new Error('REAL_QUALITY_JOURNAL_OVER_CAP')
      }
      if (row.kind === 'local-before-forward') {
        if (
          !['health', 'props', 'models', 'tokens', 'embeddings'].includes(String(row.operation)) ||
          !Number.isSafeInteger(row.inputs) ||
          Number(row.inputs) < 0
        )
          throw new Error('REAL_QUALITY_JOURNAL_INVALID_LOCAL_SEND')
        state.local[row.operation as 'health' | 'props' | 'models' | 'tokens' | 'embeddings']++
        state.local.inputs += Number(row.inputs)
      }
      if (row.kind === 'response') state.responses++
      if (row.kind === 'transport-error') state.transportErrors++
    }
    retireOwner()
    if (state.forwarded.generations > effectiveLimits.generations || state.forwarded.judges > effectiveLimits.judges)
      throw new Error('REAL_QUALITY_JOURNAL_OVER_CAP')
    if (
      input.preparationOnly &&
      (state.forwarded.generations !== input.preparationOnly.forwarded.generations ||
        state.forwarded.judges !== input.preparationOnly.forwarded.judges)
    )
      throw new Error('REAL_QUALITY_PREPARATION_COUNTERS_CHANGED')
    sequence = rows.length
    expectedBytes = previous.length
    state.journalSha256 = digest(previous)
    if (amendment && !amendmentSeen) {
      if (
        previous.length !== amendment.childPrefix.bytes ||
        !owner?.closed ||
        rows.at(-1)?.kind !== 'session-close' ||
        !same(state.forwarded, amendment.childPrefix.forwarded)
      )
        throw new Error('REAL_QUALITY_CALL_LIMIT_AMENDMENT_HISTORY_INVALID')
      // A durable control row precedes every new session and spend. A crash
      // here is resumable with this receipt; older readers reject its kind.
      record('call-limit-amendment', amendment.marker)
    }
    if (!rows.length) record('binding', continuation ? { continuation } : {})
    record('session-open', { pid: process.pid, ...(input.preparationOnly ? { preparationOnly: true } : {}) })
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
  const runtimes = new Map<string, { pid: number; child: import('node:child_process').ChildProcess }>(),
    snapshot = () => {
      if (!state.closed) {
        try {
          const bytes = journalBytes()
          if (bytes.length !== expectedBytes || digest(bytes) !== state.journalSha256) throw new Error('REAL_QUALITY_JOURNAL_CHANGED')
        } catch (error) {
          failClosed()
          throw error
        }
      }
      return JSON.parse(
        JSON.stringify({ ...state, armed: action ? { purposes: action.purposes, actionHash: action.hash } : null })
      ) as RealQualityNetworkState
    },
    deny: (code: string, meta?: Record<string, unknown>) => never = (code, meta = {}) => {
      state.denied++
      if (!state.closed) record('denied', { reason: code, ...meta })
      throw new Error('REAL_QUALITY_' + code)
    },
    assertOpen = () => {
      if (state.closed || poisoned) throw new Error('REAL_QUALITY_BOUNDARY_CLOSED')
    },
    disarm = () => {
      assertOpen()
      if (action) {
        const previous = action
        action = null
        try {
          record('disarm', { actionHash: previous.hash })
        } finally {
          previous.abort.abort(new Error('REAL_QUALITY_ACTION_ENDED'))
        }
      }
    },
    close = () => {
      if (state.closed) return
      try {
        disarm()
        record('session-close', { pid: process.pid })
      } finally {
        state.closed = true
        action?.abort.abort()
        action = null
        runtimes.clear()
        fs.closeSync(fd)
      }
    }
  host.__realQualityNetwork = {
    arm(requested, actionId) {
      assertOpen()
      if (input.preparationOnly) throw new Error('REAL_QUALITY_PREPARATION_ONLY')
      const selected = typeof requested === 'string' ? [requested] : [...requested],
        actionHash = digest(JSON.stringify({ actionId }))
      if (
        !ready ||
        action ||
        !selected.length ||
        new Set(selected).size !== selected.length ||
        selected.some((value) => !purposes.includes(value)) ||
        typeof actionId !== 'string' ||
        !actionId ||
        actionId.length > 512 ||
        actions.has(actionHash)
      )
        throw new Error('REAL_QUALITY_ACTION_INVALID')
      if (
        selected.some(
          (value) =>
            state.forwarded[value === 'generation' ? 'generations' : 'judges'] >=
            effectiveLimits[value === 'generation' ? 'generations' : 'judges']
        )
      )
        throw new Error('REAL_QUALITY_CAP_EXHAUSTED')
      record('arm', { purposes: selected, actionHash })
      actions.add(actionHash)
      action = { purposes: selected, hash: actionHash, abort: new AbortController() }
    },
    disarm,
    read: snapshot
  }
  process.once('exit', close)
  const registerHandle = electron.ipcMain.handle.bind(electron.ipcMain)
  electron.ipcMain.handle = (channel, listener) => {
    if (channel !== 'today:briefing') return registerHandle(channel, listener)
    return registerHandle(channel, async (...args) => {
      assertOpen()
      const sender = (args[0] as { sender?: { id?: unknown } } | undefined)?.sender?.id,
        reasonCode = 'REAL_QUALITY_OPTIONAL_BRIEFING_DISABLED'
      record('optional-capability', {
        capability: 'today:briefing',
        reasonCode,
        senderId: Number.isSafeInteger(sender) && Number(sender) > 0 ? sender : null
      })
      state.optionalCapabilityInvocationsRejected++
      throw new Error(reasonCode)
    })
  }
  const originalSpawn = childProcess.spawn,
    spawning = childProcess as unknown as { spawn: (...args: unknown[]) => import('node:child_process').ChildProcess }
  if (localBinding)
    spawning.spawn = function (this: unknown, ...args: unknown[]) {
      let origin: string | undefined
      try {
        const argv = args[1],
          options = args[2] as { shell?: unknown } | undefined
        if (
          !state.closed &&
          typeof args[0] === 'string' &&
          fs.realpathSync(args[0]) === localBinding.binaryPath &&
          Array.isArray(argv) &&
          !options?.shell &&
          argv.every((value) => typeof value === 'string')
        ) {
          const ambiguous = argv.some(
              (value) =>
                value === '--model' ||
                value === '-a' ||
                value === '--embeddings' ||
                /^--(?:model|host|port|embedding|embeddings)=/.test(value) ||
                /^-m.+/.test(value)
            ),
            one = (flag: string) => (argv.filter((value) => value === flag).length === 1 ? argv[argv.indexOf(flag) + 1] : undefined),
            modelPath = one('-m'),
            port = one('--port')
          if (
            !ambiguous &&
            argv.filter((value) => value === '--embedding').length === 1 &&
            one('--host') === '127.0.0.1' &&
            typeof port === 'string' &&
            /^[1-9][0-9]{0,4}$/.test(port) &&
            Number(port) <= 65535 &&
            typeof modelPath === 'string' &&
            fs.realpathSync(modelPath) === localBinding.modelPath
          ) {
            attestedFile(localBinding.binaryPath, localBinding.binarySha256)
            attestedFile(localBinding.modelPath, localBinding.modelSha256)
            origin = 'http://127.0.0.1:' + port
          }
        }
      } catch {
        /* Unproved children are never enrolled; the real spawn is untouched. */
      }
      const child = Reflect.apply(originalSpawn, this, args) as import('node:child_process').ChildProcess
      let registered = false
      const register = () => {
        if (registered || state.closed || !origin || !child.pid || child.exitCode !== null || child.signalCode !== null) return
        try {
          if (runtimes.has(origin)) throw new Error('duplicate runtime origin')
          record('local-runtime', {
            pid: child.pid,
            originHash: digest(origin),
            binaryHash: localBinding.binarySha256,
            modelHash: localBinding.modelSha256
          })
          runtimes.set(origin, { pid: child.pid, child })
          registered = true
        } catch {
          failClosed()
        }
      }
      // Actual PID exists at spawn return, before LlamaServer's first health call.
      register()
      child.once('spawn', () => {
        register()
        if (!registered || !origin || state.closed) return
        try {
          if (runtimes.get(origin)?.pid !== child.pid) throw new Error('REAL_QUALITY_LOCAL_PID_CHANGED')
          record('local-runtime-spawn', { pid: child.pid, originHash: digest(origin) })
        } catch {
          failClosed()
        }
      })
      child.once('exit', () => {
        if (!origin || !registered) return
        runtimes.delete(origin)
        if (!state.closed) {
          try {
            record('local-runtime-exit', { pid: child.pid, originHash: digest(origin) })
          } catch {
            failClosed()
          }
        }
      })
      return child
    }
  const netForward = electron.net.fetch.bind(electron.net),
    globalForward = globalThis.fetch.bind(globalThis),
    guarded = async (
      boundary: string,
      forward: typeof fetch,
      request: RequestInfo | URL,
      init?: RequestInit & { bypassCustomProtocolHandlers?: boolean }
    ) => {
      assertOpen()
      let url: URL, method: string
      try {
        const value = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url
        url = new URL(value)
        method = (init?.method ?? (typeof request === 'object' && !(request instanceof URL) ? request.method : 'GET')).toUpperCase()
      } catch {
        state.attempts++
        record('attempt', { boundary })
        deny('REQUEST_UNCLASSIFIED', { boundary })
      }
      const meta = {
        boundary,
        method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'].includes(method!) ? method! : 'OTHER',
        urlHash: digest(url!.href)
      }
      state.attempts++
      record('attempt', meta)
      if (init?.bypassCustomProtocolHandlers) deny('BYPASS_FORBIDDEN', meta)
      const runtime = runtimes.get(url.origin),
        local =
          url.protocol === 'http:' && localHost(url) && runtime && runtime.child.exitCode === null && runtime.child.signalCode === null,
        operation =
          !url.search && !url.hash && !url.username && !url.password && local
            ? method === 'GET' && url.pathname === '/health'
              ? 'health'
              : method === 'GET' && url.pathname === '/v1/models'
                ? 'models'
                : method === 'GET' && url.pathname === '/props'
                  ? 'props'
                  : method === 'POST' && url.pathname === '/v1/embeddings'
                    ? 'embeddings'
                    : method === 'POST' && url.pathname === '/tokenize'
                      ? 'tokens'
                      : null
            : null,
        captured = action
      if (!operation && url.href !== inference) deny('URL_FORBIDDEN', meta)
      // Independent of arm/action state: no SDK, Chromium or global-fetch paid
      // path can forward while observing an older journal for preparation.
      if (!operation && input.preparationOnly) deny('PREPARATION_ONLY', meta)
      if (!operation && (!ready || !captured || method !== 'POST')) deny('NOT_ARMED_OR_METHOD', meta)
      const signal = init?.signal ?? (typeof request === 'object' && !(request instanceof URL) ? request.signal : undefined),
        merged = operation ? signal : AbortSignal.any([...(signal ? [signal] : []), captured!.abort.signal])
      if (signal?.aborted) deny('ABORTED_BEFORE_FORWARD', meta)
      if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') deny('STREAM_INIT_BODY_UNCLASSIFIED', meta)
      let inspection: Request
      try {
        inspection = new Request(typeof request === 'object' && !(request instanceof URL) ? request.clone() : request, init)
      } catch {
        deny('REQUEST_UNCLASSIFIED', meta)
      }
      const reader = inspection!.body?.getReader(),
        parts: Uint8Array[] = []
      let size = 0
      if (reader) {
        let cancel: (() => void) | undefined
        const aborted = new Promise<never>((_, reject) => {
          cancel = () => {
            void reader.cancel().catch(() => {})
            reject(new Error('REAL_QUALITY_ABORTED_BEFORE_FORWARD'))
          }
          if (merged?.aborted) cancel()
          else merged?.addEventListener('abort', cancel, { once: true })
        })
        try {
          for (;;) {
            const part = await Promise.race([reader.read(), aborted])
            if (part.done) break
            size += part.value.byteLength
            if (size > maxBodyBytes) {
              void reader.cancel().catch(() => {})
              throw new Error('REAL_QUALITY_BODY_LIMIT')
            }
            parts.push(part.value)
          }
        } catch {
          if (merged?.aborted) deny('ABORTED_BEFORE_FORWARD', meta)
          if (size > maxBodyBytes) deny('BODY_LIMIT', meta)
          deny('BODY_UNCLASSIFIED', meta)
        } finally {
          if (cancel) merged?.removeEventListener('abort', cancel)
          reader.releaseLock()
        }
      }
      if (merged?.aborted) deny('ABORTED_BEFORE_FORWARD', meta)
      assertOpen()
      const bytes = buffers.concat(parts),
        bodyHash = digest(bytes)
      let parsed: Record<string, unknown> | null = null
      if (bytes.length) {
        try {
          const value = JSON.parse(bytes.toString('utf8'))
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
          parsed = value as Record<string, unknown>
        } catch {
          if (operation === 'embeddings' || operation === 'tokens') {
            state.local.unknownInputs++
            deny('LOCAL_INPUT_UNKNOWN', meta)
          }
          deny('BODY_UNCLASSIFIED', meta)
        }
      }
      let paid: RealQualityPurpose | null = null,
        inputs = 0
      if (operation) {
        if (runtimes.get(url.origin) !== runtime) deny('LOCAL_RUNTIME_RETIRED', meta)
        if (operation === 'embeddings') {
          const list = parsed?.input
          inputs = typeof list === 'string' ? 1 : Array.isArray(list) && list.every((value) => typeof value === 'string') ? list.length : -1
          if (inputs < 0) {
            state.local.unknownInputs++
            deny('LOCAL_INPUT_UNKNOWN', meta)
          }
        }
        if (operation === 'tokens' && typeof parsed?.content !== 'string') {
          state.local.unknownInputs++
          deny('LOCAL_INPUT_UNKNOWN', meta)
        }
        record('local-before-forward', { ...meta, operation, inputs, bodyHash, pid: runtime!.pid })
        state.local[operation]++
        state.local.inputs += inputs
      } else {
        if (action !== captured || !captured) deny('ACTION_CHANGED', meta)
        const messages = parsed?.messages as { role?: unknown; content?: unknown }[] | undefined
        if (
          parsed?.model !== input.model ||
          !Array.isArray(messages) ||
          !messages.every(
            (message) =>
              message &&
              typeof message === 'object' &&
              ['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(String(message.role))
          ) ||
          !messages.some((message) => message.role === 'user')
        )
          deny('MODEL_OR_PROTOCOL_UNKNOWN', meta)
        const system = messages.filter((message) => message.role === 'system' || message.role === 'developer')
        if (!system.length || system.some((message) => typeof message.content !== 'string')) deny('MODEL_OR_PROTOCOL_UNKNOWN', meta)
        paid = system.length === 1 && digest(system[0].content as string) === input.judgeSystemSha256 ? 'judge' : 'generation'
        if (
          paid === 'judge' &&
          ((parsed!.tools !== undefined && (!Array.isArray(parsed!.tools) || parsed!.tools.length)) ||
            parsed!.functions !== undefined ||
            parsed!.function_call !== undefined ||
            (parsed!.tool_choice !== undefined && parsed!.tool_choice !== 'none') ||
            messages.length !== 2 ||
            !messages.some(
              (message) =>
                message.role === 'user' &&
                typeof message.content === 'string' &&
                message.content.startsWith('<evaluation-data>') &&
                message.content.endsWith('</evaluation-data>')
            ))
        )
          deny('JUDGE_PROTOCOL_UNKNOWN', meta)
        if (paid === 'generation' && system.some((message) => (message.content as string).includes('knowledge-answer-judge-v')))
          deny('JUDGE_PROTOCOL_UNKNOWN', meta)
        if (!captured.purposes.includes(paid)) deny('PURPOSE_FORBIDDEN', meta)
        const bucket = paid === 'generation' ? 'generations' : 'judges'
        if (state.forwarded[bucket] >= effectiveLimits[bucket]) deny('CALL_CAP', { ...meta, purpose: paid })
        // A crash between this durable record and the transport consumes credit.
        record('accepted-before-forward', { ...meta, purpose: paid, bodyHash, actionHash: captured.hash })
        state.forwarded[bucket]++
      }
      const forwarded = {
        ...init,
        redirect: 'error' as const,
        ...(merged ? { signal: merged } : {}),
        ...(boundary === 'global-fetch' ? {} : { bypassCustomProtocolHandlers: true })
      }
      let response: Response
      try {
        response = await forward(request, forwarded)
      } catch (error) {
        if (!state.closed) {
          record('transport-error', { ...meta, purpose: paid, operation })
          state.transportErrors++
        }
        throw error
      }
      if (response.redirected || (response.status >= 300 && response.status < 400)) deny('REDIRECT_FORBIDDEN', meta)
      if (!state.closed) {
        record('response', { ...meta, status: response.status, purpose: paid, operation })
        state.responses++
      }
      return response
    }
  electron.net.fetch = (request, init) => guarded('net-fetch', netForward, request, init)
  globalThis.fetch = (request, init) => guarded('global-fetch', globalForward, request, init)
  return electron.app
    .whenReady()
    .then(() => {
      for (const scheme of ['http', 'https'])
        electron.session.defaultSession.protocol.handle(scheme, (request) => guarded('default-session', netForward, request))
      ready = true
    })
    .catch((error) => {
      close()
      throw error
    })
}

export function realQualityNetworkBootstrap(input: RealQualityNetworkInput) {
  const judge = prepareIndependentJudgeInput({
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
  const configured = {
    ...input,
    judgeSystemSha256: createHash('sha256').update(judge.system).digest('hex'),
    judgeInputContract: INDEPENDENT_JUDGE_INPUT_CONTRACT
  }
  return '(' + install.toString() + ')(require("electron"), ' + JSON.stringify(configured) + ');'
}
