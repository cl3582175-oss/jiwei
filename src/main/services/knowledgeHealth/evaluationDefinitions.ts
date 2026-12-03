import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { BudgetSchema, DomainIdSchema, ModelTargetSchema, type ModelTarget } from '@shared/ragCore'
import type { PageResult } from '@shared/knowledgeHealth'
import { getSqlite, onDatabaseClosing } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { RepresentationStore } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { getProviderRow } from '../ai/providers'
import { resolveTargetPolicy, supportsDeepSeekJsonOutput } from '../ai/model'
import { registeredVaultId } from '../vaultIdentity'
import { registerEvaluationDefinition, captureRegisteredEvaluationJudge, previewEvaluationWork } from './evaluation'
import { assertRegisteredKnowledgeConnection } from './vault'
import { retrievalEvaluationDefinition } from './retrievalEvaluation'
import {
  modelAnswerEvaluationDefinition,
  INDEPENDENT_JUDGE_METRIC,
  INDEPENDENT_JUDGE_PROMPT_HASH,
  INDEPENDENT_JUDGE_PARSER_HASH
} from './judge'
import { INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH, INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH, resolveIndependentJudge } from './judgeInput'

import {
  KEY,
  identitySchema,
  hashIdentity,
  recordSchema,
  catalogSchema,
  createSchema,
  listSchema,
  type StoredConfiguration,
  type EvaluationDefinitionConfiguration
} from './evaluationDefinitionEncoding'
import { loadEvaluationDefinitionCatalogIn, listEvaluationDefinitionsIn, evaluationDefinitionDtoIn } from './evaluationDefinitionRead'
export type { EvaluationDefinitionConfiguration } from './evaluationDefinitionEncoding'

type State = { records: StoredConfiguration[]; registrations: Set<string>; off: () => void }
const owners = new WeakMap<Database.Database, State>(),
  registrations = new Map<string, { stop: () => void; owners: Set<Database.Database> }>()
function namespace(opened: OpenedRepresentationVault): void {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function definitionReadRuntime(opened: OpenedRepresentationVault) {
  return {
    ...opened,
    assertNamespace: () => {
      namespace(opened)
      return assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
    },
    createAccess: () => {
      throw new Error('READ_ONLY_SCOPE')
    },
    isDefinitionRegistered: (metricVersion: string) => owners.get(opened.connection)?.registrations.has(metricVersion) ?? false
  }
}
function load(opened: OpenedRepresentationVault) {
  return loadEvaluationDefinitionCatalogIn(definitionReadRuntime(opened))
}
function supported(value: StoredConfiguration): boolean {
  return (
    value.metricBaseVersion === INDEPENDENT_JUDGE_METRIC && resolveIndependentJudge(value.judgePromptHash, value.judgeParserHash) !== null
  )
}

/** Exact catalog identity only. Retaining typed model/budget fields neither
 * registers a definition nor quotes credentials, prices or a model request. */
export function captureManualEvaluationDefinition(
  opened: OpenedRepresentationVault,
  input: { configurationId?: string; metricVersion?: string }
) {
  const read = () =>
      load(opened).configurations.find((value) =>
        input.configurationId ? value.configurationId === input.configurationId : value.metricVersion === input.metricVersion
      ),
    value = read()
  if (!value) throw new Error('NOT_FOUND')
  const fingerprint = payloadHash(JSON.stringify(value)),
    assertCurrent = () => {
      if (payloadHash(JSON.stringify(read() ?? null)) !== fingerprint) throw new Error('STALE_INPUT')
    }
  assertCurrent()
  return {
    identity: { configurationId: value.configurationId, configurationHash: value.configurationHash, metricVersion: value.metricVersion },
    parentIds: [] as string[],
    assertCurrent
  }
}
function release(connection: Database.Database): void {
  const state = owners.get(connection)
  if (!state) return
  for (const key of state.registrations) {
    const registration = registrations.get(key)
    registration?.owners.delete(connection)
    if (registration && !registration.owners.size) {
      registration.stop()
      registrations.delete(key)
    }
  }
  state.off()
  owners.delete(connection)
}
/** Restore exact historical metadata. A new protocol never reinterprets an
 * old configuration, and appending another version does not revoke its runs. */
export function restoreEvaluationDefinitions(opened: OpenedRepresentationVault): void {
  const catalog = load(opened),
    previous = owners.get(opened.connection)
  if (
    previous &&
    (catalog.configurations.length < previous.records.length ||
      previous.records.some((item, index) => JSON.stringify(item) !== JSON.stringify(catalog.configurations[index])))
  )
    throw new Error('SCHEMA_INCOMPATIBLE')
  const state = previous ?? { records: [], registrations: new Set<string>(), off: () => {} }
  if (!previous) {
    state.off = onDatabaseClosing((closing) => {
      if (closing === opened.connection) release(closing)
    })
    owners.set(opened.connection, state)
  }
  const retrieval = retrievalEvaluationDefinition()
  if (!state.registrations.has(retrieval.metricVersion)) {
    let registration = registrations.get(retrieval.metricVersion)
    if (!registration) {
      registration = { stop: registerEvaluationDefinition(retrieval), owners: new Set() }
      registrations.set(retrieval.metricVersion, registration)
    }
    registration.owners.add(opened.connection)
    state.registrations.add(retrieval.metricVersion)
  }
  for (const item of catalog.configurations) {
    if (!supported(item) || state.registrations.has(item.metricVersion)) continue
    let registration = registrations.get(item.metricVersion)
    if (!registration) {
      const definition = modelAnswerEvaluationDefinition(
          {
            resultKind: item.resultKind,
            judgeTarget: item.judgeTarget,
            generationBudget: item.generationBudget,
            perCellBudget: item.judgeBudget
          },
          { judgePromptHash: item.judgePromptHash, judgeParserHash: item.judgeParserHash }
        ),
        stop = registerEvaluationDefinition({ ...definition, metricVersion: item.metricVersion })
      registration = { stop, owners: new Set() }
      registrations.set(item.metricVersion, registration)
    }
    registration.owners.add(opened.connection)
    state.registrations.add(item.metricVersion)
  }
  state.records = freeze(catalog.configurations)
}
/** Startup restores saved definitions before queued evaluations are resumed.
 * Empty catalogs need no provider/profile initialization. */
export function restoreCurrentEvaluationDefinitions(): void {
  const connection = getSqlite()
  restoreEvaluationDefinitions({ connection, vaultId: registeredVaultId(connection) })
}
function dto(opened: OpenedRepresentationVault, value: StoredConfiguration): EvaluationDefinitionConfiguration {
  return evaluationDefinitionDtoIn(definitionReadRuntime(opened), value)
}
export function listEvaluationDefinitions(opened: OpenedRepresentationVault, raw: unknown): PageResult<EvaluationDefinitionConfiguration> {
  const input = listSchema.parse(raw)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  restoreEvaluationDefinitions(opened)
  return listEvaluationDefinitionsIn(definitionReadRuntime(opened), raw)
}
/** Only appends a new explicit configuration. Equal content is idempotent;
 * changing target or either budget never mutates an existing definition. */
export function configureEvaluationDefinition(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): EvaluationDefinitionConfiguration {
  const input = createSchema.parse(raw)
  z.string()
    .min(1)
    .max(128)
    .refine((value) => !!value.trim())
    .parse(actor)
  namespace(opened)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  restoreEvaluationDefinitions(opened)
  let judgePromptHash = INDEPENDENT_JUDGE_PROMPT_HASH
  let judgeParserHash = INDEPENDENT_JUDGE_PARSER_HASH
  try {
    const provider = getProviderRow(input.judgeTarget.providerId, opened.connection)
    if (
      !provider.enabled ||
      !z.array(z.string()).parse(JSON.parse(provider.models)).includes(input.judgeTarget.model) ||
      resolveTargetPolicy(provider, input.judgeTarget).effectiveEffort !== input.judgeTarget.effort
    )
      throw new Error('INVALID_INPUT')
    if (supportsDeepSeekJsonOutput(provider, input.judgeTarget)) {
      judgePromptHash = INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH
      judgeParserHash = INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH
    }
  } catch {
    throw new Error('INVALID_INPUT')
  }
  const identity = identitySchema.parse({
      metricBaseVersion: INDEPENDENT_JUDGE_METRIC,
      judgePromptHash,
      judgeParserHash,
      resultKind: 'normal_chain_answer',
      judgeTarget: input.judgeTarget,
      generationBudget: input.generationBudget,
      judgeBudget: input.judgeBudget
    }),
    configurationHash = hashIdentity(identity)
  const result = opened.connection.transaction(() => {
    namespace(opened)
    const catalog = load(opened),
      existing = catalog.configurations.find((value) => value.configurationHash === configurationHash)
    if (existing) return existing
    if (catalog.configurations.length >= 1000) throw new Error('RESOURCE_LIMIT')
    const value = recordSchema.parse({
        ...identity,
        configurationId: uuidv7(),
        configurationHash,
        metricVersion: `${identity.metricBaseVersion}:config:${configurationHash}`,
        createdAt: Date.now(),
        createdBy: actor
      }),
      next = catalogSchema.parse({ ...catalog, configurations: [...catalog.configurations, value] })
    opened.connection
      .prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(KEY, JSON.stringify(next))
    return value
  })()
  restoreEvaluationDefinitions(opened)
  return dto(opened, result)
}

/** The calibration owner resolves this stored configuration through the exact
 * plan resolver; a caller-supplied model binding never becomes authority. */
export function captureConfiguredJudge(opened: OpenedRepresentationVault, metricVersion: string) {
  restoreEvaluationDefinitions(opened)
  const record = load(opened).configurations.find((value) => value.metricVersion === metricVersion)
  if (!record || !supported(record) || !owners.get(opened.connection)?.registrations.has(metricVersion))
    throw new Error('EVALUATION_JUDGE_UNCONFIGURED')
  const current = captureRegisteredEvaluationJudge(opened, {
      evaluationMode: 'answer',
      resultKind: record.resultKind,
      metricVersion: record.metricVersion,
      judgePromptHash: record.judgePromptHash,
      judgeParserHash: record.judgeParserHash
    }),
    { id: _id, ...model } = current.binding.modelBinding,
    judgeIdentityHash = payloadHash(
      JSON.stringify({ configurationHash: record.configurationHash, model, perCellBudget: current.binding.perCellBudget })
    ),
    fingerprint = JSON.stringify(record)
  return Object.freeze({
    configuration: dto(opened, record),
    binding: current.binding,
    judgeIdentityHash,
    assertCurrent() {
      restoreEvaluationDefinitions(opened)
      if (JSON.stringify(load(opened).configurations.find((value) => value.metricVersion === metricVersion)) !== fingerprint)
        throw new Error('EVALUATION_CONTROL_CHANGED')
      current.assertCurrent()
    }
  })
}

const configuredPreviewSchema = z.strictObject({
  vaultId: z.string().min(1),
  datasetVersionId: DomainIdSchema,
  candidateManifestId: DomainIdSchema,
  configurationId: DomainIdSchema,
  generationTarget: ModelTargetSchema,
  repetitions: z.number().int().positive().safe().max(1000),
  budget: BudgetSchema,
  gatePolicyVersion: DomainIdSchema
})
/** Renderer supplies selectors and an explicit target only. Actual candidate
 * ancestry and manifest/profile/strategy controls are reconstructed in Main;
 * the existing preview owner then resolves and protects the final plan. */
export async function previewConfiguredEvaluationWork(opened: OpenedRepresentationVault, actor: string, raw: unknown) {
  const input = configuredPreviewSchema.parse(raw)
  namespace(opened)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  restoreEvaluationDefinitions(opened)
  const definition = load(opened).configurations.find((value) => value.configurationId === input.configurationId)
  if (!definition) throw new Error('NOT_FOUND')
  if (!supported(definition) || !owners.get(opened.connection)?.registrations.has(definition.metricVersion))
    throw new Error('EVALUATION_SCORER_UNCONFIGURED')
  return previewProtocolEvaluationWork(opened, actor, input, { ...definition, evaluationMode: 'answer' }, input.generationTarget)
}
const retrievalPreviewSchema = configuredPreviewSchema.omit({ configurationId: true, generationTarget: true })
/** Selectable production retrieval mode needs no generation target or secret.
 * Main fixes k and native-coordinate matching; ordinary hybrid retrieval still
 * uses its admitted local query owner and the frozen per-cell budget. */
export async function previewRetrievalEvaluationWork(opened: OpenedRepresentationVault, actor: string, raw: unknown) {
  const input = retrievalPreviewSchema.parse(raw)
  namespace(opened)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  restoreEvaluationDefinitions(opened)
  const { evaluate: _evaluate, ...definition } = retrievalEvaluationDefinition(),
    configurationHash = payloadHash(JSON.stringify(definition))
  return previewProtocolEvaluationWork(opened, actor, input, { ...definition, configurationHash }, null)
}
async function previewProtocolEvaluationWork(
  opened: OpenedRepresentationVault,
  actor: string,
  input: z.infer<typeof retrievalPreviewSchema>,
  definition: {
    configurationHash: string
    evaluationMode: 'answer' | 'retrieval'
    resultKind: import('@shared/ragCore').EvaluationPlan['resultKind']
    metricVersion: string
    judgePromptHash: string
    judgeParserHash: string
  },
  generationTarget: ModelTarget | null
) {
  const store = new RepresentationStore(opened),
    read = (id: string) => {
      const manifest = store.getManifest({ vaultId: opened.vaultId, id }),
        row = opened.connection.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(id) as { strategy_hash: string },
        profiles = opened.connection
          .prepare(
            `SELECT e.root_type,e.root_id,e.revision_id,r.parser_profile_id,r.recipe_id
          FROM index_manifest_entries e JOIN representation_revisions r ON r.id=e.revision_id WHERE e.manifest_id=? ORDER BY e.root_type,e.root_id`
          )
          .all(id) as { root_type: string; root_id: string; revision_id: string; parser_profile_id: string; recipe_id: string }[]
      return { manifest, strategyHash: row.strategy_hash, profiles }
    }
  let candidate: ReturnType<typeof read>, baseline: ReturnType<typeof read>
  try {
    candidate = read(input.candidateManifestId)
    baseline = candidate.manifest.baseManifestId ? read(candidate.manifest.baseManifestId) : candidate
  } catch {
    throw new Error('STALE_INPUT')
  }
  const changed = new Set<'parser' | 'recipe' | 'embedding' | 'retrieval' | 'correction'>(),
    profileIdentity = (value: ReturnType<typeof read>, field: 'parser_profile_id' | 'recipe_id') =>
      JSON.stringify(value.profiles.map((item) => [item.root_type, item.root_id, item[field]]))
  if (candidate.manifest.ref.id !== baseline.manifest.ref.id) {
    if (profileIdentity(candidate, 'parser_profile_id') !== profileIdentity(baseline, 'parser_profile_id')) changed.add('parser')
    if (profileIdentity(candidate, 'recipe_id') !== profileIdentity(baseline, 'recipe_id')) changed.add('recipe')
    if (
      candidate.manifest.embeddingProfileId !== baseline.manifest.embeddingProfileId ||
      candidate.manifest.compatibilityEpoch !== baseline.manifest.compatibilityEpoch
    )
      changed.add('embedding')
    if (candidate.strategyHash !== baseline.strategyHash || candidate.manifest.memberHash !== baseline.manifest.memberHash)
      changed.add('retrieval')
    if (candidate.manifest.purpose === 'health_correction') changed.add('correction')
  }
  const intentHash = payloadHash(
      JSON.stringify({
        encoding: 'configured-evaluation-intent-v1',
        configurationHash: definition.configurationHash,
        generationTarget,
        budget: input.budget,
        repetitions: input.repetitions,
        candidate: { memberHash: candidate.manifest.memberHash, strategyHash: candidate.strategyHash, profiles: candidate.profiles },
        baseline: { memberHash: baseline.manifest.memberHash, strategyHash: baseline.strategyHash, profiles: baseline.profiles }
      })
    ),
    configuration = (value: ReturnType<typeof read>, role: 'baseline' | 'candidate') => ({
      id: uuidv7(),
      manifestId: value.manifest.ref.id,
      role,
      modelProfileId: null,
      parserProfileId: null,
      parserBindings: [],
      strategyHash: value.strategyHash,
      controlHash: intentHash,
      changedVariables: role === 'candidate' ? [...changed] : []
    })
  return previewEvaluationWork(opened, actor, {
    type: 'evaluate',
    plan: {
      type: 'preview',
      datasetVersionId: input.datasetVersionId,
      baseManifestId: baseline.manifest.ref.id,
      candidateManifestId: candidate.manifest.ref.id,
      configurations: [
        configuration(baseline, 'baseline'),
        ...(baseline.manifest.ref.id === candidate.manifest.ref.id ? [] : [configuration(candidate, 'candidate')])
      ],
      modelProfileId: null,
      modelTarget: generationTarget,
      evaluationMode: definition.evaluationMode,
      resultKind: definition.resultKind,
      metricVersion: definition.metricVersion,
      judgePromptHash: definition.judgePromptHash,
      judgeParserHash: definition.judgeParserHash,
      gatePolicyVersion: input.gatePolicyVersion,
      repetitions: input.repetitions,
      budget: input.budget
    }
  })
}
