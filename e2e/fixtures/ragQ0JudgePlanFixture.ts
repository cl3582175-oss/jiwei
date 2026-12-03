import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { Q0_CATEGORIES, assertQ0FrozenIndex, hashQ0, type Q0Payload } from './ragQ0'
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

export function collectionFixture(directory: string, sourceCount = 1) {
  const original = 'Original fact',
    originals = Array.from({ length: sourceCount }, (_, index) => {
      const path = join(directory, `original-${index + 1}.txt`),
        referencePath = join(directory, `reference-${index + 1}.json`),
        body = index === 0 ? original : `Additional original fact ${index + 1}`,
        reference = JSON.stringify({ body })
      writeFileSync(path, body)
      writeFileSync(referencePath, reference)
      return {
        sourceId: index === 0 ? 'actual-source' : `actual-source-${index + 1}`,
        revisionId: `01900000-0000-7000-8000-${String(index + 1).padStart(12, '0')}`,
        source: {
          id: `S${index + 1}`,
          path,
          filename: `original-${index + 1}.txt`,
          sha256: sha(body),
          origin: 'test original',
          referencePath,
          referenceSha256: sha(reference)
        }
      }
    }),
    first = originals[0].source
  const payload: Q0Payload = {
    schemaVersion: 1,
    version: 'plan-fixture',
    categories: [...Q0_CATEGORIES],
    sources: originals.map((item) => item.source),
    questions: Q0_CATEGORIES.flatMap((category) =>
      Array.from({ length: 5 }, (_, i) => ({
        id: `${category}-${i}`,
        category,
        q: `question ${category}-${i}`,
        ...(category === 'followup' ? { prev: `previous ${i}` } : {}),
        scopeSourceIds: [],
        goldAtoms: [
          {
            id: `${category}-${i}-a`,
            sourceIds: ['S1'],
            quote: original,
            requiredFragments: [original],
            locators: [
              { sourceId: 'S1', rawPath: first.referencePath, rawSha256: first.referenceSha256, field: 'body', start: 0, end: original.length }
            ]
          }
        ]
      }))
    )
  }
  const file = (name: string, data: unknown, immutable = false) => {
      const path = join(directory, name),
        bytes = JSON.stringify(data)
      writeFileSync(path, bytes, { mode: immutable ? 0o444 : 0o600 })
      return { path, sha256: sha(bytes) }
    },
    dataset = { ...file('dataset.json', { datasetHash: hashQ0(payload), payload }), datasetHash: hashQ0(payload) },
    bindings = Object.fromEntries(originals.map((item) => [item.source.id, item.sourceId])),
    state = {
      manifestId: 'manifest',
      memberHash: sha('member'),
      profileId: null,
      compatibilityEpoch: null,
      roots: originals.map((item) => ({ type: 'source' as const, id: item.sourceId, revisionId: item.revisionId }))
    },
    indexFingerprint = assertQ0FrozenIndex(state, bindings),
    indexSnapshot = file('index.json', { state }),
    library = file('library.json', { datasetHash: dataset.datasetHash, userData: directory, bindings }),
    applicationCommit = 'c'.repeat(40),
    label = 'fixture',
    answers = payload.questions.map((question) => {
      const conversationId = uuidv7(),
        messageId = uuidv7(),
        previousId = uuidv7(),
        response = {
          conversationId,
          message: {
            id: messageId,
            conversationId,
            role: 'assistant',
            status: 'done',
            content: 'real saved fixture answer',
            citations: [],
            readiness: []
          }
        }
      return {
        id: question.id,
        score: null,
        error: null,
        judge_not_run: true,
        judgeState: 'not_run',
        response,
        pendingAnswer: { conversationId, messageId },
        ...(question.prev
          ? {
              previousResponse: {
                conversationId,
                message: { id: previousId, conversationId, role: 'assistant', status: 'done', content: 'previous answer' }
              },
              pendingPreviousAnswer: { conversationId, messageId: previousId }
            }
          : {})
      }
    }),
    raw = {
      datasetHash: dataset.datasetHash,
      commit: applicationCommit,
      label,
      mode: 'answers-only',
      phaseProtocol: 'q0-answer-collection-v1',
      stageAccepted: false,
      userData: directory,
      bindings,
      frozenIndex: { fingerprint: indexFingerprint, state, snapshot: indexSnapshot },
      answerModel: 'deepseek-flash',
      judgeModel: null,
      judgeProtocol: null,
      judgeRuntimeProtocol: null,
      judgeEffort: null,
      judgeTransport: null,
      judgeOwnerSha256: null,
      retrievalRows: [],
      errors: [],
      sameProviderJudgeBias: false,
      answers
    },
    rawRef = file('answers.json', raw, true),
    manifest = {
      protocol: 'q0-answer-collection-v1',
      applicationCommit,
      label,
      userData: directory,
      dataset,
      library,
      indexSnapshot,
      indexFingerprint,
      answers: rawRef,
      expected: 35,
      answersGenerated: 35,
      judges: 0,
      answerAccuracy: null,
      stageAccepted: false,
      cases: answers.map((row) => ({
        id: row.id,
        conversationId: row.response.conversationId,
        messageId: row.response.message.id,
        capturedResponseHash: hashQ0(row.response),
        judge_not_run: true
      })),
      authority: 'Collection identity only. Judge planning must revalidate all actual stored message owners and dependencies in Main.'
    },
    ref = file('collection.json', manifest, true)
  return {
    ref,
    raw,
    manifest,
    payload,
    rewriteRaw() {
      chmodSync(rawRef.path, 0o600)
      writeFileSync(rawRef.path, JSON.stringify(raw))
      chmodSync(rawRef.path, 0o444)
      manifest.answers.sha256 = sha(readFileSync(rawRef.path))
      return this.rewriteManifest()
    },
    rewriteManifest() {
      chmodSync(ref.path, 0o600)
      writeFileSync(ref.path, JSON.stringify(manifest))
      chmodSync(ref.path, 0o444)
      ref.sha256 = sha(readFileSync(ref.path))
      return ref
    }
  }
}
