import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { q8ResumeHash, validateQ8RetainedBasis } from './q8UiResumeEvidence'

const id = z.string().min(1),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  root = z.object({ vaultId: id, entityType: z.literal('source'), entityId: id }),
  proof = z.object({
    issueId: id,
    originalRunId: id,
    originalMessageId: id,
    originalAnswerHash: hash,
    evalRunId: id,
    evalPlanId: id,
    caseId: id,
    datasetVersionId: id,
    resultIds: z.array(id).length(2),
    frozenN: z.literal(8),
    candidateManifestId: id,
    publicationId: id,
    activeSequence: z.number().int().positive(),
    verificationRunId: id,
    verificationMessageId: id,
    verificationAnswerHash: hash,
    originals: z.array(z.object({ root, originalHash: hash })).length(1)
  }),
  resolvedSchema = z.object({
    state: z.literal('resolved'),
    reasonCodes: z.array(z.string()).length(0),
    original: z.object({ runId: id, messageId: id, conversationId: id, question: id, previousQuestion: z.string().nullable() }),
    newAnswer: z.object({ messageId: id, conversationId: id, text: z.string() }),
    proof,
    receipt: z.object({
      receiptId: id,
      issueId: id,
      issueVersion: z.number().int().positive(),
      actor: id,
      confirmedAt: z.number().int().positive(),
      comparison: z.object({ originalsCompared: z.literal(true), newAnswerCompared: z.literal(true), note: id }),
      proof,
      proofAvailability: z.literal('available')
    })
  })
const equal = isDeepStrictEqual

export function inspectQ8ForeignTailBoundary(rows: unknown[]) {
  const optional = z.strictObject({
      kind: z.literal('optional-capability'),
      capability: z.literal('today:briefing'),
      reasonCode: z.literal('Q8_UI_ONLY_OPTIONAL_BRIEFING_DISABLED'),
      senderId: z.number().int().nonnegative().nullable()
    }),
    kind = (row: unknown) => z.object({ kind: z.string() }).safeParse(row).data?.kind,
    generations = rows.filter((row) => kind(row) === 'generations').length,
    judges = rows.filter((row) => kind(row) === 'judges').length,
    optionalCapabilityRejections = rows.filter((row) => optional.safeParse(row).success),
    unclassified = rows.length - generations - judges - optionalCapabilityRejections.length
  return {
    passed: optionalCapabilityRejections.length === rows.length,
    attempts: { generations, judges, unclassified },
    optionalCapabilityRejections
  }
}

/** A distinct resume authority for a fresh, fully completed Q8 whose only
 * missing segment is foreign reading/closed collection. It never changes the
 * original failed result or widens the historical locator-failure reader. */
export function validateQ8ForeignTailPacket(packet: { result: unknown; run: unknown; attachments: { name: string; bytes: Buffer }[] }) {
  try {
    const raw = z
        .object({
          passed: z.literal(false),
          appClosed: z.literal(true),
          peerClosed: z.literal(true),
          mainHash: hash,
          evidenceKind: z.literal('controlled-loopback-compiled-main-issue-resolution-engineering'),
          failures: z.tuple([
            z.literal('READONLY_SOURCE_UNEXPECTED_HANDLE'),
            z.literal('READONLY_SOURCE_PHASE_TAINTED'),
            z.literal('READONLY_SOURCE_PHASE_TAINTED')
          ]),
          rendererErrors: z.array(z.unknown()).length(0),
          backgroundDenied: z.array(z.unknown()).length(0),
          realProviderCalled: z.literal(false),
          issueResolutionJudges: z.literal(8),
          physicalModelSends: z.object({ generations: z.literal(30), judges: z.literal(8), requestsReceived: z.literal(38) }),
          wires: z
            .array(z.object({ hash, toolResults: z.number().int(), members: z.array(z.object({ hash, actualHash: hash })) }))
            .length(30),
          observations: z.record(z.string(), z.unknown()),
          latestLiveTerminal: z
            .object({
              active: z.object({ manifest_id: id, sequence: z.number().int() }),
              counts: z.object({
                eval_plans: z.literal(1),
                eval_runs: z.literal(1),
                eval_execution_attempts: z.literal(8),
                eval_scoring_attempts: z.literal(8)
              }),
              hashes: z.record(z.string(), hash)
            })
            .passthrough()
        })
        .parse(packet.result),
      run = z
        .object({
          returnCode: z.literal(1),
          sourceHead: id,
          sourceHeadAfter: id,
          mainSha256Before: hash,
          mainSha256After: hash,
          newIndependentControlledFixture: z.literal(true),
          oldInvalidatedFixturesReused: z.literal(false)
        })
        .parse(packet.run),
      basis = validateQ8RetainedBasis(raw.observations),
      attachment = (name: string) => {
        const values = packet.attachments.filter((value) => value.name === name)
        if (values.length !== 1) throw new Error('Q8_FOREIGN_TAIL_ATTACHMENT_INVALID')
        return { name, sha256: q8ResumeHash(values[0].bytes), value: JSON.parse(values[0].bytes.toString()) }
      },
      resolvedAttachment = attachment('issue-resolution-native-receipt'),
      resolved = resolvedSchema.parse(resolvedAttachment.value),
      readyGeometry = attachment('incremental-a11y-issue-resolution-native-ready'),
      resolvedGeometry = attachment('incremental-a11y-issue-resolution-native-resolved'),
      startup = z
        .object({
          currentVaultId: id,
          jobs: z
            .array(
              z.object({
                id,
                kind: z.literal('index.sync'),
                status: z.literal('done'),
                progress: z.literal(1),
                attempts: z.literal(1),
                error: z.null(),
                key: z.literal('index.sync'),
                payloadHash: hash,
                resultHash: hash
              })
            )
            .max(2),
          indexStartup: z.object({ notes: z.literal(0), sources: z.literal(0), configured: z.literal(true) }).optional()
        })
        .parse(attachment('native-q8-foreign-startup-index-settled').value),
      restarted = z
        .object({
          evaluation: z.record(z.string(), z.unknown()),
          active: z.unknown(),
          traces: z.array(z.object({ id, payload: z.object({ retention: z.object({ messageId: id, conversationId: id }) }) })).length(1)
        })
        .parse(raw.observations['native-q8-restarted-resolved']),
      original = resolved.proof.originals[0],
      verifiedRetention = z
        .object({ retention: z.object({ messageId: id, conversationId: id, manifestId: id }) })
        .parse(basis.verified.traces[0].payload).retention
    for (const value of [readyGeometry, resolvedGeometry])
      z.object({ kind: z.literal('native-new-panel-keyboard-and-bounds-engineering'), passed: z.literal(true) }).parse(value.value)
    if (
      run.sourceHead !== run.sourceHeadAfter ||
      run.mainSha256Before !== raw.mainHash ||
      run.mainSha256After !== raw.mainHash ||
      (startup.indexStartup
        ? startup.jobs.length !== 0
        : new Set(startup.jobs.map((job) => job.id)).size !== 2 ||
          startup.jobs.some((job) => job.payloadHash !== q8ResumeHash('{}') || job.resultHash !== q8ResumeHash('{"added":0,"removed":0}'))) ||
      raw.wires.some((wire, index) => wire.toolResults !== index % 3 || wire.members.some((member) => member.hash !== member.actualHash)) ||
      !equal(resolved.proof, resolved.receipt.proof) ||
      resolved.receipt.issueId !== resolved.proof.issueId ||
      resolved.proof.evalRunId !== basis.eight.evaluation.runs[0].id ||
      resolved.proof.evalPlanId !== basis.eight.evaluation.plans[0].id ||
      new Set(resolved.proof.resultIds).size !== 2 ||
      resolved.proof.resultIds.some((id) => !basis.eight.evaluation.results.some((result) => result.id === id)) ||
      resolved.proof.candidateManifestId !== basis.published.active.manifestId ||
      resolved.proof.activeSequence !== basis.published.active.sequence ||
      resolved.proof.verificationRunId !== basis.verified.traces[0].id ||
      resolved.proof.verificationMessageId !== verifiedRetention.messageId ||
      resolved.newAnswer.messageId !== verifiedRetention.messageId ||
      resolved.newAnswer.conversationId !== verifiedRetention.conversationId ||
      q8ResumeHash(resolved.newAnswer.text) !== resolved.proof.verificationAnswerHash ||
      original.root.vaultId !== basis.eight.evaluation.vaultId ||
      original.originalHash !== basis.eight.evaluation.originalHash ||
      resolved.original.messageId !== resolved.proof.originalMessageId ||
      resolved.original.runId !== resolved.proof.originalRunId ||
      restarted.traces[0].id !== resolved.original.runId ||
      restarted.traces[0].payload.retention.messageId !== resolved.original.messageId ||
      restarted.traces[0].payload.retention.conversationId !== resolved.original.conversationId ||
      !equal(restarted.active, basis.verified.active) ||
      !equal(restarted.evaluation.results, basis.eight.evaluation.results) ||
      raw.latestLiveTerminal.active.manifest_id !== basis.verified.active.manifestId ||
      raw.latestLiveTerminal.active.sequence !== basis.verified.active.sequence
    )
      throw new Error('Q8_FOREIGN_TAIL_PROOF_INVALID')
    return {
      ...basis,
      mainSha256: raw.mainHash,
      sourceHead: run.sourceHead,
      historicalSends: { generations: 30, judges: 8 },
      resolved,
      root: original.root,
      terminal: raw.latestLiveTerminal,
      priorForeign: startup,
      reusedAttachments: [resolvedAttachment, readyGeometry, resolvedGeometry].map(({ name, sha256 }) => ({ name, sha256 }))
    }
  } catch (error) {
    if (error instanceof Error && /^Q8_FOREIGN_TAIL_.*_INVALID$/.test(error.message)) throw error
    throw new Error('Q8_FOREIGN_TAIL_INPUT_INVALID', { cause: error })
  }
}

export function readQ8ForeignTailEvidence(directory: string) {
  const owned = realpathSync(directory),
    runDirectory = dirname(dirname(owned)),
    originalPath = join(owned, 'publication-native-result.json'),
    originalBytes = readFileSync(originalPath),
    runPath = join(runDirectory, 'run-receipt.json'),
    runBytes = readFileSync(runPath),
    reportPath = join(runDirectory, 'playwright.json'),
    reportBytes = readFileSync(reportPath),
    attachments: { name: string; bytes: Buffer }[] = [],
    collect = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(collect)
      if (!value || typeof value !== 'object') return
      const object = value as Record<string, unknown>
      if (Array.isArray(object.attachments))
        for (const raw of object.attachments) {
          const item = z.object({ name: id, body: z.string().optional() }).parse(raw)
          if (item.body) attachments.push({ name: item.name, bytes: Buffer.from(item.body, 'base64') })
        }
      for (const [key, item] of Object.entries(object)) if (key !== 'attachments') collect(item)
    }
  collect(JSON.parse(reportBytes.toString()))
  const raw = JSON.parse(originalBytes.toString()) as {
      directory: string
      independentTemplate?: { path: string; sha256: string }
      actualPublicRequests?: { phase: string; path: string; sha256: string; templateSha256: string }[]
    },
    basis = validateQ8ForeignTailPacket({ result: raw, run: JSON.parse(runBytes.toString()), attachments })
  if (realpathSync(raw.directory) !== owned) throw new Error('Q8_FOREIGN_TAIL_DIRECTORY_INVALID')
  const owner = JSON.parse(readFileSync(join(owned, 'q8-public-owner-checkpoint.json'), 'utf8')) as {
      mainSha256: string
      template: unknown
      requests: unknown
      ownerReceipts: { phase: string; value: unknown }[]
    },
    ownerValue = (phase: string) => {
      const rows = owner.ownerReceipts.filter((row) => row.phase === phase)
      if (rows.length !== 1) throw new Error('Q8_FOREIGN_TAIL_OWNER_CHECKPOINT_INVALID')
      return rows[0].value
    },
    frozenDataset = z
      .object({ versionId: id, state: z.literal('frozen'), annotationProvenance: z.literal('human_confirmed') })
      .parse(ownerValue('owner-q8-freeze-dataset')),
    dataset = z
      .object({ cases: z.object({ items: z.array(z.object({ caseId: id, value: z.object({ question: id }) })) }) })
      .parse(ownerValue('owner-q8-dataset-detail')),
    confirmation = z
      .object({ response: z.object({ evalPlanId: id, evalRunId: id }) })
      .parse(ownerValue('owner-q8-evaluation-work-confirmed')),
    preview = z
      .object({ response: z.object({ evaluation: z.object({ plan: z.object({ configurations: z.array(z.object({ id, role: id })) }) }) }) })
      .parse(ownerValue('owner-q8-evaluation-preview')),
    originalCases = dataset.cases.items.filter((value) => value.value.question === basis.resolved.original.question),
    candidate = preview.response.evaluation.plan.configurations.filter((value) => value.role === 'candidate'),
    cells = z.array(z.object({ id, case_id: id, configuration_id: id })).parse(basis.eight.evaluation.cells),
    selected = new Set(
      cells
        .filter(
          (cell) =>
            cell.case_id === basis.resolved.proof.caseId && candidate.some((configuration) => configuration.id === cell.configuration_id)
        )
        .map((cell) => cell.id)
    ),
    selectedResults = basis.eight.evaluation.results
      .filter((result) => selected.has(result.matrix_cell_id))
      .map((result) => result.id)
      .sort()
  if (
    !raw.independentTemplate ||
    !raw.actualPublicRequests ||
    owner.mainSha256 !== basis.mainSha256 ||
    !equal(owner.template, raw.independentTemplate) ||
    !equal(owner.requests, raw.actualPublicRequests) ||
    q8ResumeHash(readFileSync(raw.independentTemplate.path)) !== raw.independentTemplate.sha256 ||
    frozenDataset.versionId !== basis.resolved.proof.datasetVersionId ||
    originalCases.length !== 1 ||
    originalCases[0].caseId !== basis.resolved.proof.caseId ||
    confirmation.response.evalRunId !== basis.resolved.proof.evalRunId ||
    confirmation.response.evalPlanId !== basis.resolved.proof.evalPlanId ||
    candidate.length !== 1 ||
    selectedResults.length !== 2 ||
    !equal(selectedResults, [...basis.resolved.proof.resultIds].sort()) ||
    !basis.published.publications.some((value) => {
      const row = value as { id?: string; to_manifest_id?: string; eval_run_id?: string }
      return (
        row.id === basis.resolved.proof.publicationId &&
        row.to_manifest_id === basis.resolved.proof.candidateManifestId &&
        row.eval_run_id === basis.resolved.proof.evalRunId
      )
    })
  )
    throw new Error('Q8_FOREIGN_TAIL_OWNER_CHECKPOINT_INVALID')
  for (const request of raw.actualPublicRequests)
    if (
      !realpathSync(request.path).startsWith(owned + '/') ||
      request.templateSha256 !== raw.independentTemplate.sha256 ||
      q8ResumeHash(readFileSync(request.path)) !== request.sha256
    )
      throw new Error('Q8_FOREIGN_TAIL_FROZEN_REQUEST_INVALID')
  return {
    ...basis,
    originalResultSha256: q8ResumeHash(originalBytes),
    sourceArtifacts: [
      { path: originalPath, sha256: q8ResumeHash(originalBytes) },
      { path: runPath, sha256: q8ResumeHash(runBytes) },
      { path: reportPath, sha256: q8ResumeHash(reportBytes) },
      { path: raw.independentTemplate.path, sha256: raw.independentTemplate.sha256 },
      ...raw.actualPublicRequests.map(({ path, sha256 }) => ({ path, sha256 })),
      ...[
        'publication-observations.jsonl',
        'publication-owner-observations.jsonl',
        'q8-public-owner-checkpoint.json',
        'readonly-source-sidecar-observations.jsonl'
      ].map((name) => {
        const path = join(owned, name)
        return { path, sha256: q8ResumeHash(readFileSync(path)) }
      })
    ]
  }
}
