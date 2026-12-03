import { z } from 'zod'
import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { ParserCapabilities, HealthResult } from '@shared/knowledgeHealth'
import { DomainIdSchema, type SourceCapabilities } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { RepresentationStore } from '../ai/representationStore'
import { captureJobWorkerBuild } from '../jobs'
import { DOCUMENT_PIPELINE_HASH, DOCUMENT_PROFILE, NATIVE_DOCUMENT_PROFILE, hashFile } from '../parsers/documentRuntime'
import { healthContext, healthOperation } from './healthContext'
import { assertPublicLocalPreviewRoot, authorizePreviewRevision } from './previewPolicy'
import { readStoredRecipe } from './processingRecipe'
import { captureOriginal } from './sourceInput'

type Component = ParserCapabilities['components'][number]
export type ParserProfileRecord = {
  id: string
  engine: string
  package_version: string
  model_hash: string | null
  grammar_hash: string | null
  runtime_capabilities: string
  profile_hash: string
}
type Observation = { components: Component[]; guards: (() => void | Promise<void>)[]; reasonCode: string | null }
const unknownCapabilities = (reasonCode: string): SourceCapabilities => ({
  parse: { status: 'unknown', reasonCode },
  preview: { status: 'unknown', reasonCode },
  locate: { status: 'unknown', reasonCode },
  edit: { status: 'unknown', reasonCode }
})
const component = (
  kind: Component['kind'],
  id: string,
  version: string | null,
  state: Component['state'],
  reasonCode: string | null
): Component => ({ kind, id, version, state, reasonCode })

/** These are installed-owner observations, not registrations or execution
 * grants. Unknown engines never acquire support from their database label. */
export async function observeParser(parser: ParserProfileRecord): Promise<Observation> {
  const components: Component[] = [],
    guards: Observation['guards'] = []
  let facts: Record<string, unknown>
  try {
    facts = z.record(z.string(), z.unknown()).parse(JSON.parse(parser.runtime_capabilities))
  } catch {
    return {
      components: [component('engine', parser.engine, parser.package_version, 'unapproved', 'PARSER_PROFILE_UNAPPROVED')],
      guards,
      reasonCode: 'PARSER_PROFILE_UNAPPROVED'
    }
  }
  const unapproved = (): Observation => ({
    components: [component('engine', parser.engine, parser.package_version, 'unapproved', 'PARSER_PROFILE_UNAPPROVED')],
    guards,
    reasonCode: 'PARSER_PROFILE_UNAPPROVED'
  })
  if (parser.engine === 'jiwei-document-pipeline' || parser.engine === 'jiwei-code-pipeline') {
    const code = parser.engine === 'jiwei-code-pipeline' ? await import('../parsers/codeJobs') : null,
      expectedHash = code?.CODE_PIPELINE_HASH ?? DOCUMENT_PIPELINE_HASH
    if (
      parser.profile_hash !== expectedHash ||
      parser.package_version !== (code ? '1' : '2') ||
      parser.model_hash !== (code ? null : DOCUMENT_PIPELINE_HASH) ||
      parser.grammar_hash !== (code?.CODE_GRAMMAR_HASH ?? null) ||
      JSON.stringify(facts.components) !== JSON.stringify([DOCUMENT_PROFILE.id, NATIVE_DOCUMENT_PROFILE.id]) ||
      facts.scope !== 'local-host-component' ||
      (code && facts.grammarHash !== code.CODE_GRAMMAR_HASH)
    )
      return unapproved()
    components.push(component('engine', parser.engine, parser.package_version, 'available', null))
    const { documentComponent } = await import('../parsers/documentJobs'),
      installed = documentComponent()
    let reasonCode: string | null = null
    for (const store of [installed.store, installed.nativeStore]) {
      const observed = await store.probeInstalled(),
        state = observed.state === 'available' ? 'available' : observed.state === 'missing' ? 'missing' : 'unsupported'
      components.push(
        component(
          'runtime',
          store.profile.id,
          'python' in store.profile ? store.profile.python : store.profile.runtime,
          state,
          observed.reasonCode
        )
      )
      if (observed.state === 'available') guards.push(observed.assertCurrent)
      else reasonCode ??= observed.reasonCode
    }
    // Both document and code owners execute these exact shipped scripts. The
    // component probe verifies its installed inventory; this checks the same
    // fixed application resources without starting a worker or taking a lease.
    if (!reasonCode) {
      try {
        for (const [name, expected] of [
          ['worker.py', DOCUMENT_PROFILE.workerHash],
          ['controlled-worker.sb', DOCUMENT_PROFILE.sandboxHash]
        ] as const) {
          const path = join(installed.resourcesDir, name),
            before = await lstat(path, { bigint: true }),
            stamp = [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join(':')
          if (!before.isFile() || before.isSymbolicLink() || (await hashFile(path)) !== expected) {
            reasonCode = 'RESOURCE_SCRIPT_MISMATCH'
            break
          }
          guards.push(async () => {
            const now = await lstat(path, { bigint: true })
            if ([now.dev, now.ino, now.size, now.mtimeNs, now.ctimeNs].join(':') !== stamp) throw new Error('STALE_INPUT')
          })
        }
      } catch (error) {
        reasonCode = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'RESOURCE_MISSING' : 'RESOURCE_SCRIPT_MISMATCH'
      }
    }
    if (code) components.push(component('grammar', code.CODE_GRAMMAR_HASH, null, reasonCode ? 'unsupported' : 'available', reasonCode))
    if (!code) components.push(component('model', DOCUMENT_PROFILE.id, null, reasonCode ? 'unsupported' : 'available', reasonCode))
    return { components, guards, reasonCode }
  }
  const protocols = {
    'jiwei-original-text': 'jiwei-original-text-v1',
    'jiwei-builtin-document': 'jiwei-builtin-document-v1',
    'jiwei-builtin-code': 'jiwei-builtin-code-v1',
    'jiwei-table-pipeline': 'jiwei-table-pipeline-v1',
    'jiwei-native-pipeline': 'jiwei-native-pipeline-v1'
  } as const
  if (
    !Object.hasOwn(protocols, parser.engine) ||
    facts.protocol !== protocols[parser.engine as keyof typeof protocols] ||
    parser.package_version !== '1' ||
    payloadHash(parser.runtime_capabilities) !== parser.profile_hash
  )
    return unapproved()
  components.push(component('engine', parser.engine, parser.package_version, 'available', null))
  if (parser.engine === 'jiwei-original-text') return { components, guards, reasonCode: null }
  try {
    const build = captureJobWorkerBuild()
    guards.push(build.assertCurrent)
    components.push(component('runtime', build.hash, null, 'available', null))
  } catch {
    components.push(component('runtime', parser.engine, null, 'missing', 'RESOURCE_MISSING'))
    return { components, guards: [], reasonCode: 'RESOURCE_MISSING' }
  }
  if (facts.family === 'media') {
    try {
      const speech = await (await import('../asr')).captureInstalledAsr()
      if (
        JSON.stringify(facts.speech) !== JSON.stringify({ hash: speech.proof.hash, runtimeHash: speech.proof.runtimeHash }) ||
        parser.model_hash !== speech.proof.hash
      )
        throw new Error('MEDIA_RESOURCE_CHANGED')
      guards.push(speech.assertCurrentSync)
      components.push(component('model', speech.proof.hash, null, 'available', null))
    } catch (error) {
      const changed = error instanceof Error && error.message === 'MEDIA_RESOURCE_CHANGED',
        reasonCode = changed ? 'MEDIA_RESOURCE_CHANGED' : 'MEDIA_ENGINE_UNAVAILABLE'
      components.push(component('model', parser.model_hash ?? 'asr', null, changed ? 'unsupported' : 'missing', reasonCode))
      return { components, guards, reasonCode }
    }
  }
  return { components, guards, reasonCode: null }
}

/** Current, local source metadata and retained IR only. Reading this endpoint
 * never configures a recipe/profile, acquires an index pin or runtime lease,
 * starts a parser/model, downloads resources or performs cleanup. */
export function parserCapabilities(raw: HealthInput<'parserCapabilities'>): Promise<HealthResult<ParserCapabilities>> {
  return healthOperation('parserCapabilities', raw, async (input) => {
    const opened = healthContext(),
      { connection: db, vaultId } = opened,
      { ref } = input
    assertPublicLocalPreviewRoot(db, vaultId, ref)
    const epoch = opened.access.policyStamp().epoch
    let original: Awaited<ReturnType<typeof captureOriginal>> | null = null
    try {
      original = await captureOriginal(opened, ref)
    } catch {
      // A missing original is a blocked observation, never source support.
    }
    const active = () =>
        db
          .prepare(
            "SELECT e.revision_id,r.recipe_id FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id JOIN representation_revisions r ON r.id=e.revision_id WHERE a.key='retrieval' AND e.root_type=? AND e.root_id=?"
          )
          .get(ref.entityType, ref.entityId) as { revision_id: string; recipe_id: string } | undefined,
      selected = active(),
      limitations = new Set<string>(),
      store = new RepresentationStore(opened)
    let capabilities = unknownCapabilities(original ? 'SOURCE_CAPABILITIES_UNMEASURED' : 'ORIGINAL_UNAVAILABLE'),
      observedParser: string | null = null,
      assertRevisionCurrent = () => {}
    if (selected && original) {
      try {
        const revision = db.transaction(() => {
          const authority = authorizePreviewRevision(db, vaultId, ref, selected.revision_id)
          return store.readSnapshotRevision({ vaultId, id: selected.revision_id }, authority)
        })()
        if (revision.sourceIR?.snapshotHash === original.proof.snapshotHash) {
          capabilities = structuredClone(revision.sourceIR.capabilities)
          observedParser = revision.sourceIR.parserProfileId
          const retained = () =>
              db
                .prepare('SELECT availability,source_ir_payload_id,source_ir_hash FROM parser_artifacts WHERE revision_id=?')
                .get(selected.revision_id),
            before = JSON.stringify(retained())
          assertRevisionCurrent = () => {
            // The same owner rechecks expiry and current storage authorization;
            // an earlier decoded IR cannot remain a cached support grant.
            authorizePreviewRevision(db, vaultId, ref, selected.revision_id)
            if (JSON.stringify(retained()) !== before) throw new Error('STALE_INPUT')
          }
        } else limitations.add('SOURCE_CAPABILITIES_STALE')
      } catch {
        limitations.add('SOURCE_CAPABILITIES_UNAVAILABLE')
      }
    }
    const inheritRecipe = !input.parserProfileId || input.parserProfileId === observedParser,
      recipeId = input.recipeId ?? (inheritRecipe && DomainIdSchema.safeParse(selected?.recipe_id).success ? selected!.recipe_id : null),
      recipeRow = () => (recipeId ? db.prepare('SELECT config,config_hash FROM processing_recipes WHERE id=?').get(recipeId) : undefined),
      recipeBefore = recipeRow()
    let recipe: ReturnType<typeof readStoredRecipe> | null = null
    if (recipeId) {
      try {
        recipe = readStoredRecipe(db, recipeId)
      } catch {
        limitations.add('RECIPE_UNCONFIGURED')
        capabilities.parse = { status: 'unknown', reasonCode: 'RECIPE_UNCONFIGURED' }
      }
    }
    if (input.parserProfileId && recipe?.config.parserProfileId && input.parserProfileId !== recipe.config.parserProfileId)
      throw new Error('INVALID_INPUT')
    const parserProfileId = input.parserProfileId ?? recipe?.config.parserProfileId ?? observedParser,
      readParser = () =>
        parserProfileId
          ? (db
              .prepare(
                'SELECT id,engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash FROM parser_profiles WHERE id=?'
              )
              .get(parserProfileId) as ParserProfileRecord | undefined)
          : undefined,
      parser = readParser(),
      observation = parser
        ? await observeParser(parser)
        : { components: [], guards: [], reasonCode: parserProfileId ? 'PARSER_PROFILE_UNAPPROVED' : null }
    if (parserProfileId !== observedParser) capabilities = unknownCapabilities('PARSER_CAPABILITIES_NOT_OBSERVED')
    if (observation.reasonCode) {
      limitations.add(observation.reasonCode)
      capabilities.parse = {
        status: observation.reasonCode === 'PARSER_PROFILE_UNAPPROVED' ? 'unknown' : 'unavailable',
        reasonCode: observation.reasonCode
      }
    }
    const check = () => {
      const current = healthContext()
      if (current.connection !== db || current.vaultId !== vaultId) throw new Error('WRONG_VAULT')
      assertPublicLocalPreviewRoot(db, vaultId, ref)
      if (current.access.policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
      original?.assertCurrent()
      assertRevisionCurrent()
      if (
        JSON.stringify(active()) !== JSON.stringify(selected) ||
        JSON.stringify(readParser()) !== JSON.stringify(parser) ||
        JSON.stringify(recipeRow()) !== JSON.stringify(recipeBefore)
      )
        throw new Error('STALE_INPUT')
    }
    check()
    for (const assertCurrent of observation.guards) {
      try {
        await assertCurrent()
      } catch {
        throw new Error('STALE_INPUT')
      }
      check()
    }
    return { ref, capabilities, parserProfileId, recipeId, components: observation.components, limitations: [...limitations] }
  })
}
