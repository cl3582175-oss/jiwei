import { z } from 'zod'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import type { ProposalInput } from '../proposals'
import type { CourseQuickNote } from '../../lib/courseLearning'
import { canReadSource } from '../attachmentsAccess'
import { canUseNote } from '../notePrivacy'
import { sourceEvidenceDependencyGraphs } from '../sourceEvidence'
import { currentRepresentationVault } from '../ai/requestReader'
import {
  captureRootMetadataDependencies,
  captureWebMetadataDependencies,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies,
  noteEvidenceDependencyGraphs
} from '../ai/evidenceDependencies'
import { protectProposalEvidence } from '../attachmentDerived'
import { createProposal } from '../proposals'
import { createNote } from '../notes'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  StepSchema = z.strictObject({
    id: z.uuidv7(),
    kind: z.enum(['map', 'organize', 'quiz']),
    parents: z.array(z.uuidv7()),
    systemHash: sha,
    promptHash: sha,
    resultHash: sha
  })
export type CourseGenerationStep = z.infer<typeof StepSchema>

/** Captures actual source/note owners. Appended transcript segments are checked
 * by the producer, rather than invalidated by a global input/policy epoch. */
export function captureCourseEvidence(sourceId: string, learner?: { noteId: string; notes: CourseQuickNote[] }) {
  const opened = currentRepresentationVault(),
    connection = opened.connection,
    source = () =>
      connection.prepare('SELECT id,title,kind,url,asset_id FROM sources WHERE id=?').get(sourceId) as
        { id: string; title: string; kind: string; url: string | null; asset_id: string | null } | undefined,
    initial = source(),
    sourceStamp = () => hash([source(), sourceEvidenceDependencyGraphs(connection, sourceId)]),
    capturedSource = sourceStamp(),
    consumedNote = learner?.notes.length ? learner : null,
    noteStamp = () => (consumedNote ? hash(noteEvidenceDependencyGraphs(connection, consumedNote.noteId)) : null),
    capturedNote = noteStamp(),
    rootRef = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: sourceId }
  if (!initial || !canReadSource(sourceId, null, connection)) throw new Error('COURSE_INPUT_UNAVAILABLE')
  const policy = mergeEvidenceDependencies(newId(), [
      captureRootMetadataDependencies(opened, newId(), rootRef, initial),
      ...(initial.url ? [captureWebMetadataDependencies(opened, newId(), initial.url, initial)] : []),
      ...(consumedNote
        ? [
            captureRootMetadataDependencies(
              opened,
              newId(),
              { vaultId: opened.vaultId, entityType: 'note', entityId: consumedNote.noteId },
              consumedNote.notes
            )
          ]
        : [])
    ]),
    context = JSON.stringify({ evidenceDependencies: policy }),
    input = {
      opened,
      sourceId,
      assertCurrent(): void {
        if (
          getSqlite() !== connection ||
          !connection.open ||
          sourceStamp() !== capturedSource ||
          noteStamp() !== capturedNote ||
          !canReadSource(sourceId, null, connection) ||
          (consumedNote && !canUseNote(consumedNote.noteId, null, connection)) ||
          !historyEvidenceDependenciesReadable(context, '', connection)
        )
          throw new Error('COURSE_INPUT_UNAVAILABLE')
      },
      graph(metadata: unknown, includeLearner = false): EvidenceDependencyGraph {
        input.assertCurrent()
        const id = newId()
        // These are stored transcript/slide/learner views, not immutable source
        // quotations or a capability to read a different browser page.
        return mergeEvidenceDependencies(id, [
          captureRootMetadataDependencies(opened, id, rootRef, metadata),
          ...(initial.url ? [captureWebMetadataDependencies(opened, id, initial.url, metadata)] : []),
          ...(includeLearner && consumedNote
            ? [
                captureRootMetadataDependencies(
                  opened,
                  id,
                  { vaultId: opened.vaultId, entityType: 'note', entityId: consumedNote.noteId },
                  consumedNote.notes
                )
              ]
            : [])
        ])
      }
    }
  input.assertCurrent()
  return input
}
type CourseInput = ReturnType<typeof captureCourseEvidence>

/** Logical structured inputs/results and parent steps, not transport-attempt
 * attestation. Filtering a map's rows cannot discard its consumed ancestry. */
export function courseGenerationStep(
  kind: CourseGenerationStep['kind'],
  request: { system: string; prompt: string },
  result: unknown,
  inputs: EvidenceDependencyGraph[],
  parents: { step: CourseGenerationStep; graph: EvidenceDependencyGraph }[] = []
) {
  const step = StepSchema.parse({
    id: newId(),
    kind,
    parents: parents.map((parent) => parent.step.id),
    systemHash: payloadHash(request.system),
    promptHash: payloadHash(request.prompt),
    resultHash: hash(result)
  })
  return { step, graph: mergeEvidenceDependencies(step.id, [...inputs, ...parents.map((parent) => parent.graph)]) }
}

/** Shared by organization and quiz review: output, dependency metadata and
 * logical generation facts either commit together or produce no success event. */
export function commitCourseProposal(
  noteId: string | null,
  newNoteTitle: string,
  proposal: Omit<ProposalInput, 'noteId'>,
  input: CourseInput,
  generated: { graph: EvidenceDependencyGraph; steps: CourseGenerationStep[] },
  guard: () => void
): { noteId: string; proposalId: string } {
  const effects: (() => void)[] = [],
    afterCommit = (effect: () => void) => effects.push(effect),
    result = input.opened.connection
      .transaction(() => {
        input.assertCurrent()
        guard()
        const target = noteId ?? createNote({ title: newNoteTitle }).id,
          saved = createProposal({ ...proposal, noteId: target }, afterCommit)
        protectProposalEvidence(saved.id, generated.graph, afterCommit)
        const row = input.opened.connection.prepare('SELECT note_id,title,model,sources,ops FROM proposals WHERE id=?').get(saved.id) as {
            note_id: string
            title: string
            model: string | null
            sources: string | null
            ops: string
          },
          payload = JSON.parse(row.ops),
          graph = EvidenceDependencyGraphSchema.parse(payload.evidenceDependencies),
          steps = z.array(StepSchema).min(1).parse(generated.steps),
          seen = new Set<string>()
        for (const step of steps) {
          if (
            seen.has(step.id) ||
            step.parents.some((parent) => !seen.has(parent)) ||
            !graph.dependencies.some((edge) => edge.parent.type === 'artifact' && edge.parent.artifactRef === step.id)
          )
            throw new Error('COURSE_STEP_ANCESTRY_UNAVAILABLE')
          seen.add(step.id)
        }
        input.opened.connection.prepare('UPDATE proposals SET ops=? WHERE id=?').run(
          JSON.stringify({
            ...payload,
            courseGeneration: {
              version: 'course-generation-v1',
              vaultId: input.opened.vaultId,
              sourceId: input.sourceId,
              payloadHash: hash(row),
              graphHash: hash(payload.evidenceDependencies),
              steps,
              stepsHash: hash(steps)
            }
          }),
          saved.id
        )
        return { noteId: target, proposalId: saved.id }
      })
      .immediate()
  for (const effect of effects) effect()
  return result
}
