import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { EmbeddingProfile, ProseBoundaryPolicy } from '../../../../shared/ragCore'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions, putDerivedPayload } from '../../../db/derivedPayloads'
import { freezeEmbeddingSpace } from '../../ai/embeddingProfile'
import { registerRecipe, readRecipeSelection, selectRecipe } from '../processingRecipe'
import type { DocumentProseConfiguration } from '../proseConfiguration'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
const fixture = vi.hoisted(() => ({ dir: '', db: null as Database.Database | null, orm: null as ReturnType<typeof drizzle> | null }))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  dataDir: () => fixture.dir
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
const vaultId = 'prose-calibration-engineering-contract',
  root = { vaultId, entityType: 'note' as const, entityId: 'original' }
let db: Database.Database
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-prose-calibration-'))
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare(
    "INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('original','Engineering originals',1,1,1,1)"
  ).run()
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(JSON.stringify({ embedding: { mode: 'local' } }))
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  fixture.db = null
  rmSync(fixture.dir, { recursive: true, force: true })
})
function insert(table: string, fields: Record<string, unknown>) {
  const id = uuidv7(),
    row = { id, created_at: 1, ...fields }
  db.prepare(
    `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
      .map(() => '?')
      .join(',')})`
  ).run(...Object.values(row))
  return id
}
// Generated contract rows model an already confirmed/frozen dataset. They are
// not real human annotations, calibration admission, or formal quality gold.
function dataset(
  provenance = 'human_confirmed',
  labelOrigin?: string,
  emptyHumanBasis = false,
  referencePadding = 0,
  caseCount = 2,
  family: ProseBoundaryPolicy['sourceFamily'] = 'native_note'
) {
  const id = insert('eval_datasets', { name: 'Engineering boundary schema', updated_at: 1 }),
    versionId = insert('eval_dataset_versions', {
      dataset_id: id,
      version: 1,
      collection_hash: 'a'.repeat(64),
      state: 'draft',
      annotation_provenance: JSON.stringify(provenance)
    }),
    scope = { ownerType: 'dataset_version' as const, ownerId: versionId, lifecycle: 'frozen-prose-labels-v1' },
    scopeKey = JSON.stringify(['dataset_version', versionId, scope.lifecycle]),
    cases: string[] = []
  for (const [index, expected] of Array.from({ length: caseCount }, (_, index) => (index % 2 ? 'continue' : 'split')).entries()) {
    const left = {
        rootRef: root,
        originalHash: 'b'.repeat(64),
        location: { kind: 'native', recordId: `pair${index}:left`, precision: 'unit' }
      },
      right = {
        rootRef: root,
        originalHash: 'b'.repeat(64),
        location: { kind: 'native', recordId: `pair${index}:right`, precision: 'unit' }
      },
      humanOrigin = { authorRef: 'engineering-contract-author', confirmedAt: 2, basis: 'Contract simulation only, not real human gold' },
      atoms: string[] = []
    for (const span of [left, right]) {
      const fact = putDerivedPayload(db, scope, Buffer.from('independently bound original quotation'))
      atoms.push(
        insert('eval_evidence_atoms', {
          payload_scope_key: scopeKey,
          dataset_version_id: versionId,
          source_key: 'engineering-original',
          root_type: 'note',
          root_id: root.entityId,
          original_hash: span.originalHash,
          native_spans: JSON.stringify([span]),
          assertion_payload_id: fact,
          required_context_payload_id: null,
          units: '[]',
          equivalence_policy: '{"version":"1","acceptedExpressions":[]}',
          human_origin: JSON.stringify({ authorRef: humanOrigin.authorRef, confirmedAt: humanOrigin.confirmedAt }),
          human_basis_payload_id: putDerivedPayload(db, scope, Buffer.from(emptyHumanBasis ? '' : humanOrigin.basis)),
          availability: 'available'
        })
      )
    }
    const label = {
        version: 'prose-boundary-label-v1',
        ...(labelOrigin ? { origin: labelOrigin } : {}),
        sourceFamily: family,
        expected,
        left: { text: index % 2 === 0 ? 'Alpha. ' : 'Beta. ', spans: [left] },
        right: { text: index % 2 === 0 ? 'Beta. ' : 'Gamma.', spans: [right] },
        humanOrigin
      },
      payloadId = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(label)))
    cases.push(
      insert('eval_cases', {
        payload_scope_key: scopeKey,
        version_id: versionId,
        question_payload_id: null,
        scenario: 'prose_boundary',
        format: family,
        scope: '{}',
        expected_atom_refs: ' '.repeat(referencePadding) + JSON.stringify(atoms),
        expected_answer_payload_id: payloadId,
        must_pass: 1,
        author: humanOrigin.authorRef,
        status: 'confirmed',
        availability: 'available'
      })
    )
  }
  db.prepare("UPDATE eval_dataset_versions SET frozen_at=3,state='frozen' WHERE id=?").run(versionId)
  return { datasetId: id, versionId, cases }
}
function profile(): EmbeddingProfile {
  return freezeEmbeddingSpace(db, {
    id: uuidv7(),
    model: { mode: 'local', artifactHash: 'c'.repeat(64), modelId: 'engineering-vector-fixture' },
    adapter: 'fixture',
    adapterVersion: '1',
    normalizationVersion: '1',
    serializationVersion: '1',
    queryInstruction: '',
    documentInstruction: 'doc:',
    titleTemplate: '',
    contextTemplate: '',
    tokenizer: { id: 'bytes', version: '1', artifactHash: null, specialTokenRules: 'two-markers' },
    maxInputTokens: { state: 'known', value: 200 },
    outputDimension: 2,
    distanceMetric: 'cosine',
    normalize: true,
    mrl: { enabled: false }
  }).profile
}
async function api() {
  const value = await vi
    .importActual<{
      calibrateProsePolicy(
        opened: { connection: Database.Database; vaultId: string },
        input: {
          datasetVersionId: string
          sourceFamily: 'native_note'
          locale: string
          abbreviations: string[]
          groupSentences: number
          merge: 'compatible_siblings'
          profile: EmbeddingProfile
          profileHash: string
        },
        session: {
          assertCurrent(): void
          count(text: string): Promise<{ state: 'known'; value: number }>
          embed(texts: string[]): Promise<number[][]>
        }
      ): Promise<{ state: 'ready'; policy: ProseBoundaryPolicy; assertCurrent(): void } | { state: 'unavailable'; reasonCode: string }>
      validateProsePolicy(
        opened: { connection: Database.Database; vaultId: string },
        policy: ProseBoundaryPolicy,
        owner: { assertCurrent(): void }
      ): { state: 'ready'; policy: ProseBoundaryPolicy; assertCurrent(): void } | { state: 'unavailable'; reasonCode: string }
    }>('../proseCalibration')
    .catch(() => null)
  expect(value?.calibrateProsePolicy, 'frozen independent label calibration must use the existing dataset owner').toBeTypeOf('function')
  return value!
}
function model() {
  const sent: string[] = [],
    vectors: Record<string, number[]> = { 'doc:Alpha. ': [1, 0], 'doc:Beta. ': [0, 1], 'doc:Gamma.': [0, 1] }
  return {
    sent,
    session: {
      assertCurrent() {},
      count: async (text: string) => ({ state: 'known' as const, value: Buffer.byteLength(text) + 2 }),
      embed: async (texts: string[]) =>
        texts.map((text) => {
          if (!vectors[text]) throw new Error('unexpected fixture input')
          sent.push(text)
          return vectors[text]
        })
    }
  }
}

it('fits source-family split and continuation regions from every frozen independent label and revalidates the exact evidence', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy, validateProsePolicy } = await api(),
    opened = { connection: db, vaultId },
    result = await calibrateProsePolicy(
      opened,
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  expect(result.state).toBe('ready')
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  expect(result.policy.criterion).toEqual({
    version: 'cosine-hysteresis-v1',
    splitAtMost: 0,
    continueAtLeast: 1,
    merge: 'compatible_siblings'
  })
  expect(new Set(result.policy.calibration.observations.map((row) => row.caseId))).toEqual(new Set(data.cases))
  expect(observed.sent).toHaveLength(4)
  expect(validateProsePolicy(opened, result.policy, { assertCurrent() {} }).state).toBe('ready')
  db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='original'").run()
  expect(() => result.assertCurrent()).toThrow(/PROSE_CALIBRATION_CHANGED|SOURCE_UNAUTHORIZED/)
  expect(validateProsePolicy(opened, result.policy, { assertCurrent() {} }).state).toBe('unavailable')
})

it.each(['machine_suggested', 'user_draft'])(
  'does not treat %s labels as independent human calibration or send their content',
  async (provenance) => {
    const data = dataset(provenance),
      p = profile(),
      observed = model(),
      { calibrateProsePolicy } = await api(),
      result = await calibrateProsePolicy(
        { connection: db, vaultId },
        {
          datasetVersionId: data.versionId,
          sourceFamily: 'native_note',
          locale: 'en',
          abbreviations: [],
          groupSentences: 1,
          merge: 'compatible_siblings',
          profile: p,
          profileHash: payloadHash(JSON.stringify(p))
        },
        observed.session
      )
    expect(result).toMatchObject({ state: 'unavailable' })
    expect(observed.sent).toEqual([])
  }
)

it.each([undefined, 'candidate_generated'])(
  'requires independent-original label provenance even in a confirmed frozen dataset (%s)',
  async (labelOrigin) => {
    const data = dataset('human_confirmed', labelOrigin),
      p = profile(),
      observed = model(),
      { calibrateProsePolicy } = await api(),
      result = await calibrateProsePolicy(
        { connection: db, vaultId },
        {
          datasetVersionId: data.versionId,
          sourceFamily: 'native_note',
          locale: 'en',
          abbreviations: [],
          groupSentences: 1,
          merge: 'compatible_siblings',
          profile: p,
          profileHash: payloadHash(JSON.stringify(p))
        },
        observed.session
      )
    expect(result.state).toBe('unavailable')
    expect(observed.sent).toEqual([])
  }
)

it('does not admit an empty human basis payload as independent source confirmation', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation', true),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy } = await api(),
    result = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  expect(result.state).toBe('unavailable')
  expect(observed.sent).toEqual([])
})

it('rejects a frozen report whose claimed token count exceeds the bound model capacity', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy, validateProsePolicy } = await api(),
    opened = { connection: db, vaultId },
    result = await calibrateProsePolicy(
      opened,
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  const changed = structuredClone(result.policy)
  changed.calibration.observations[0].left.tokens = 999
  expect(validateProsePolicy(opened, changed, { assertCurrent() {} })).toMatchObject({
    state: 'unavailable',
    reasonCode: 'PROSE_CALIBRATION_INPUT_MISMATCH'
  })
})

it('freezes the full source-family policy in the existing recipe and rejects another profile or legacy version', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy } = await api(),
    result = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  const parserProfileId = insert('parser_profiles', {
      engine: 'engineering-metadata-only',
      package_version: '1',
      model_hash: null,
      grammar_hash: null,
      runtime_capabilities: '{}',
      profile_hash: 'd'.repeat(64)
    }),
    config = { algorithm: 'native-structure', version: 3, parserProfileId, embeddingProfileId: p.id, prosePolicy: result.policy },
    created = registerRecipe(db, config)
  selectRecipe(db, 'engineering-prose', created.id)
  expect(readRecipeSelection(db, 'engineering-prose').config).toEqual(config)
  expect(() => registerRecipe(db, { ...config, embeddingProfileId: uuidv7() })).toThrow()
  expect(() => registerRecipe(db, { ...config, version: 2 })).toThrow()
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual({ n: 1 })
})

it('stores independent document-family policies in one immutable recipe without granting calibration authority', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    { calibrateProsePolicy } = await api(),
    fitted = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      model().session
    )
  if (fitted.state !== 'ready') throw new Error('fixture calibration unavailable')
  // Metadata-only schema fixtures. Relabeling this report does not make it a
  // document calibration; the real producer must still validate its evidence.
  const pdf = { ...structuredClone(fitted.policy), sourceFamily: 'pdf' as const },
    markdown = { ...structuredClone(fitted.policy), sourceFamily: 'markdown' as const },
    parserProfileId = insert('parser_profiles', {
      engine: 'metadata-only',
      package_version: '1',
      model_hash: null,
      grammar_hash: null,
      runtime_capabilities: '{}',
      profile_hash: 'd'.repeat(64)
    }),
    config = { algorithm: 'document-structure', version: 4, parserProfileId, embeddingProfileId: p.id, prosePolicies: [markdown, pdf] },
    registered = registerRecipe(db, config)
  selectRecipe(db, 'engineering-document-prose', registered.id)
  expect(readRecipeSelection(db, 'engineering-document-prose').config).toEqual(config)
  expect(registerRecipe(db, config).id).toBe(registered.id)
  const changed = registerRecipe(db, { ...config, prosePolicies: [{ ...markdown, groupSentences: 2 }, pdf] })
  expect(changed.id).not.toBe(registered.id)
  expect(readRecipeSelection(db, 'engineering-document-prose').id).toBe(registered.id)
  for (const invalid of [
    { ...config, version: 3 },
    { ...config, algorithm: 'code-structure' },
    { ...config, prosePolicies: [] },
    { ...config, prosePolicies: [markdown, markdown] },
    { ...config, prosePolicies: [fitted.policy] },
    { ...config, prosePolicies: [{ ...pdf, profileId: uuidv7() }] },
    { ...config, prosePolicies: [{ ...pdf, profileHash: 'f'.repeat(64) }] },
    { ...config, prosePolicy: fitted.policy }
  ])
    expect(() => registerRecipe(db, invalid)).toThrow()
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual({ n: 2 })
})

it('rejects invalid document calibration configuration before accessing any installed component or model', async () => {
  const { configureInstalledDocumentProjection } = await import('../../parsers/documentJobs'),
    configuration = {
      sourceFamily: 'markdown',
      datasetVersionId: uuidv7(),
      locale: 'en',
      abbreviations: [],
      groupSentences: 1,
      merge: 'keep_structure'
    }
  for (const input of [
    null,
    {},
    [{ ...configuration, sourceFamily: 'native_note' }],
    [{ ...configuration, sourceFamily: 'plain_text' }],
    [{ ...configuration, calibrated: true }],
    [{ ...configuration, threshold: 0.5 }],
    [configuration, configuration],
    [{ ...configuration, groupSentences: 0 }]
  ])
    await expect(configureInstalledDocumentProjection({ connection: db, vaultId }, input as never)).rejects.toMatchObject({
      name: 'ZodError'
    })
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) AS n FROM embedding_profiles').get()).toEqual({ n: 0 })
})

it('publishes multiple frozen family reports atomically and preserves the prior selection when calibration is revoked', async () => {
  // This is coordinator/SQLite evidence with a controlled model boundary.
  // These generated label rows and 768d basis vectors are not real quality or
  // installed-resource admission; separate Electron tests use the actual model.
  const markdown = dataset('human_confirmed', 'independent_original_annotation', false, 0, 2, 'markdown'),
    pdf = dataset('human_confirmed', 'independent_original_annotation', false, 0, 2, 'pdf'),
    parserProfileId = insert('parser_profiles', {
      engine: 'configuration-contract-only',
      package_version: '1',
      runtime_capabilities: '{}',
      profile_hash: 'd'.repeat(64)
    }),
    opened = { connection: db, vaultId },
    options: DocumentProseConfiguration[] = [
      { sourceFamily: 'pdf', datasetVersionId: pdf.versionId, locale: 'en', abbreviations: [], groupSentences: 1, merge: 'keep_structure' },
      {
        sourceFamily: 'markdown',
        datasetVersionId: markdown.versionId,
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'keep_structure'
      }
    ],
    embedding = await import('../../ai/localEmbedding'),
    { configureInstalledProjectionRecipe } = await import('../../ai/projectionJob')
  let revoke = false,
    alpha = 0,
    mutateCaller = true,
    changeSelection = false
  async function managed<T>(
    operation: (session: LocalEmbeddingSession) => Promise<T>,
    owner: { assertCurrent(): void; signal?: AbortSignal }
  ): Promise<T> {
    owner.assertCurrent()
    if (mutateCaller) {
      options[0].datasetVersionId = uuidv7()
      options[0].sourceFamily = 'markdown'
      mutateCaller = false
    }
    const session: LocalEmbeddingSession = {
      artifactHash: 'c'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'controlled-coordinator-contract',
      maxInputTokens: { state: 'known', value: 200 },
      assertCurrent: owner.assertCurrent,
      count: async (text) => {
        if (changeSelection) {
          changeSelection = false
          db.prepare("UPDATE processing_recipe_selection SET revision=revision+1 WHERE selector='document-projection-v1'").run()
        }
        if (revoke && text.includes('Alpha.') && ++alpha === 2)
          db.prepare("UPDATE eval_cases SET availability='unavailable' WHERE version_id=?").run(pdf.versionId)
        return { state: 'known', value: Buffer.byteLength(text) + 2 }
      },
      embed: async (texts) =>
        texts.map((text) => {
          const vector = Array<number>(768).fill(0)
          vector[text.includes('Alpha.') ? 0 : 1] = 1
          return vector
        })
    }
    return operation(session)
  }
  vi.spyOn(embedding, 'isInstalled').mockResolvedValue(true)
  vi.spyOn(embedding, 'withInstalledEmbeddingSession').mockImplementation(managed)
  const result = await configureInstalledProjectionRecipe(opened, {
    prepareParser: async () => parserProfileId,
    selector: 'document-projection-v1',
    algorithm: 'document-structure',
    version: 3,
    proseConfigurations: options
  })
  expect(result.proseBoundaries).toEqual([
    { sourceFamily: 'pdf', state: 'ready' },
    { sourceFamily: 'markdown', state: 'ready' }
  ])
  const selected = readRecipeSelection(db, 'document-projection-v1')
  expect(selected.config.version).toBe(4)
  expect(selected.config.prosePolicies?.map((p) => p.sourceFamily)).toEqual(['markdown', 'pdf'])
  expect(selected.config.prosePolicies?.find((p) => p.sourceFamily === 'pdf')?.calibration.datasetVersionId).toBe(pdf.versionId)
  revoke = true
  await expect(
    configureInstalledProjectionRecipe(opened, {
      prepareParser: async () => parserProfileId,
      selector: 'document-projection-v1',
      algorithm: 'document-structure',
      version: 3,
      proseConfigurations: [{ ...options[0], sourceFamily: 'pdf', datasetVersionId: pdf.versionId }, options[1]]
    })
  ).rejects.toThrow('PROSE_CALIBRATION_CHANGED')
  expect(readRecipeSelection(db, 'document-projection-v1')).toEqual(selected)
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual({ n: 1 })
  revoke = false
  const partial = await configureInstalledProjectionRecipe(opened, {
    prepareParser: async () => parserProfileId,
    selector: 'document-projection-v1',
    algorithm: 'document-structure',
    version: 3,
    proseConfigurations: [options[1], { ...options[0], sourceFamily: 'pdf', datasetVersionId: uuidv7() }]
  })
  expect(partial.proseBoundaries).toMatchObject([
    { sourceFamily: 'markdown', state: 'ready' },
    { sourceFamily: 'pdf', state: 'unavailable' }
  ])
  expect(readRecipeSelection(db, 'document-projection-v1').config.prosePolicies?.map((p) => p.sourceFamily)).toEqual(['markdown'])
  const beforeRace = readRecipeSelection(db, 'document-projection-v1'),
    recipeCount = db.prepare('SELECT count(*) AS n FROM processing_recipes').get()
  changeSelection = true
  await expect(
    configureInstalledProjectionRecipe(opened, {
      prepareParser: async () => parserProfileId,
      selector: 'document-projection-v1',
      algorithm: 'document-structure',
      version: 3,
      proseConfigurations: [options[1]]
    })
  ).rejects.toThrow('RECIPE_SELECTION_CHANGED')
  const afterRace = readRecipeSelection(db, 'document-projection-v1')
  expect(afterRace.id).toBe(beforeRace.id)
  expect(afterRace.revision).toBe(beforeRace.revision + 1)
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual(recipeCount)
})

it('isolates a calibration configuration and its published report from caller mutations across awaits', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy } = await api(),
    input = {
      datasetVersionId: data.versionId,
      sourceFamily: 'native_note' as const,
      locale: 'en',
      abbreviations: [] as string[],
      groupSentences: 1,
      merge: 'compatible_siblings' as const,
      profile: p,
      profileHash: payloadHash(JSON.stringify(p))
    }
  const count = observed.session.count
  observed.session.count = async (text) => {
    input.groupSentences = 2
    input.abbreviations.push('Changed.')
    return count(text)
  }
  const result = await calibrateProsePolicy({ connection: db, vaultId }, input, observed.session)
  expect(result.state).toBe('ready')
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  expect(result.policy.groupSentences).toBe(1)
  expect(result.policy.segmentation.abbreviations).toEqual([])
  Reflect.set(result.policy.criterion, 'splitAtMost', 0.5)
  expect(result.policy.criterion.splitAtMost).toBe(0)
})

async function configuredProducer() {
  const jobs = await import('../../jobs'),
    local = await import('../../ai/localEmbedding'),
    sent: string[] = []
  const worker = vi.spyOn(jobs, 'runInWorker').mockImplementation(async (task) => {
    if (task !== 'nativeUnitCapabilities') throw new Error('unexpected worker task')
    return { protocol: 'jiwei-native-units-v3', families: ['note', 'recognition', 'media', 'subtitles'] } as never
  })
  vi.spyOn(jobs, 'captureJobWorkerBuild').mockReturnValue({ hash: 'd'.repeat(64), assertCurrent() {} } as never)
  vi.spyOn(local, 'isInstalled').mockResolvedValue(true)
  const installed = vi.spyOn(local, 'withInstalledEmbeddingSession').mockImplementation(async (operation, owner) => {
    owner.assertCurrent()
    return operation({
      artifactHash: 'c'.repeat(64),
      runtimeHash: 'd'.repeat(64),
      configurationIdentity: 'engineering-session-only',
      maxInputTokens: { state: 'known', value: 200 },
      assertCurrent: owner.assertCurrent,
      count: async (text) => ({ state: 'known', value: Buffer.byteLength(text) + 2 }),
      embed: async (texts) =>
        texts.map((text) => {
          sent.push(text)
          const vector = new Array<number>(768).fill(0)
          vector[text.includes('Alpha.') ? 0 : 1] = 1
          return vector
        })
    })
  })
  const producer = await vi.importActual<{
    configureInstalledNativeProjection(
      opened: { connection: Database.Database; vaultId: string },
      family: 'note' | 'subtitles',
      options?: { datasetVersionId: string; locale: string; abbreviations: string[]; groupSentences: number; merge: 'compatible_siblings' }
    ): Promise<{
      recipeId: string
      profileId: string
      proseBoundary: { state: string; reasonCode?: string }
    }>
  }>('../../parsers/nativeJobs')
  return { producer, sent, worker, installed }
}
const calibrationOptions = (datasetVersionId: string) => ({
  datasetVersionId,
  locale: 'en',
  abbreviations: [],
  groupSentences: 1,
  merge: 'compatible_siblings' as const
})

it('configures the real native producer with a v3 family policy fitted inside its installed-model lease', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    configured = await configuredProducer(),
    result = await configured.producer.configureInstalledNativeProjection(
      { connection: db, vaultId },
      'note',
      calibrationOptions(data.versionId)
    ),
    recipe = readRecipeSelection(db, 'native-projection-v1')
  expect(recipe.config.version).toBe(3)
  expect(recipe.config.prosePolicy).toMatchObject({
    sourceFamily: 'native_note',
    profileId: result.profileId,
    criterion: { splitAtMost: 0, continueAtLeast: 1 },
    calibration: { datasetVersionId: data.versionId }
  })
  expect(result.proseBoundary).toEqual({ state: 'ready' })
  expect(configured.sent).toHaveLength(4)
  expect(JSON.stringify(recipe)).not.toContain('Alpha.')
  expect(db.prepare('SELECT count(*) AS n FROM representation_revisions').get()).toEqual({ n: 0 })
})

it('keeps an explicit unavailable calibration in structural v2 without sending unconfirmed labels', async () => {
  const data = dataset('machine_suggested'),
    configured = await configuredProducer(),
    result = await configured.producer.configureInstalledNativeProjection(
      { connection: db, vaultId },
      'note',
      calibrationOptions(data.versionId)
    )
  expect(result.proseBoundary).toEqual({ state: 'unavailable', reasonCode: 'PROSE_CALIBRATION_NOT_INDEPENDENT_FROZEN' })
  expect(readRecipeSelection(db, 'native-projection-v1').config.version).toBe(2)
  expect(configured.sent).toEqual([])
})

it('rejects prose calibration for a subtitle family before worker or model startup', async () => {
  const configured = await configuredProducer()
  await expect(
    configured.producer.configureInstalledNativeProjection({ connection: db, vaultId }, 'subtitles', calibrationOptions(uuidv7()))
  ).rejects.toThrow('PROSE_SOURCE_FAMILY_NOT_ELIGIBLE')
  expect(configured.worker).not.toHaveBeenCalled()
  expect(configured.installed).not.toHaveBeenCalled()
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual({ n: 0 })
})

it.each(['native', 'document', 'code'] as const)(
  'preserves a newer %s selection changed and restored during the initial parser await',
  async (family) => {
    // Only the slow component/model boundaries are controlled. Public config
    // entry points, recipe publication and monotonic SQLite revisions are real.
    // This is configuration concurrency evidence, not component/model admission.
    const configured = await configuredProducer(),
      { DocumentRuntimeStore } = await import('../../parsers/documentRuntime'),
      documents = await import('../../parsers/documentJobs'),
      code = await import('../../parsers/codeJobs'),
      opened = { connection: db, vaultId },
      selector = family === 'native' ? 'native-projection-v1' : `${family}-projection-v1`,
      configure = () =>
        family === 'native'
          ? configured.producer.configureInstalledNativeProjection(opened, 'note')
          : family === 'document'
            ? documents.configureInstalledDocumentProjection(opened)
            : code.configureInstalledCodeProjection(opened)
    let interleave: (() => void) | undefined
    const advance = () => {
      const action = interleave
      interleave = undefined
      action?.()
    }
    vi.spyOn(DocumentRuntimeStore.prototype, 'acquire').mockImplementation(async () => {
      advance()
      return { release: async () => {} } as never
    })
    const worker = configured.worker.getMockImplementation()!
    configured.worker.mockImplementation(async (...args) => {
      advance()
      return worker(...args)
    })
    await configure()
    const selected = readRecipeSelection(db, selector),
      replacement = registerRecipe(db, { ...selected.config, algorithm: 'alternate-configuration-metadata' }),
      recipeCount = db.prepare('SELECT count(*) AS n FROM processing_recipes').get(),
      modelStarts = configured.installed.mock.calls.length
    interleave = () => {
      selectRecipe(db, selector, replacement.id)
      selectRecipe(db, selector, selected.id)
    }
    await expect(configure()).rejects.toThrow('RECIPE_SELECTION_CHANGED')
    expect(readRecipeSelection(db, selector)).toEqual({ ...selected, revision: selected.revision + 2 })
    expect(db.prepare('SELECT count(*) AS n FROM processing_recipes').get()).toEqual(recipeCount)
    expect(configured.installed).toHaveBeenCalledTimes(modelStarts)
  }
)

it('bounds aggregate calibration metadata before loading or sending its valid whitespace-padded atom references', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation', false, 5 * 1024 * 1024),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy } = await api(),
    result = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  expect(result).toEqual({ state: 'unavailable', reasonCode: 'PROSE_CALIBRATION_RESOURCE_LIMIT' })
  expect(observed.sent).toEqual([])
})

it('invalidates a calibration lease after original-source permission is revoked and restored between model awaits', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy } = await api(),
    result = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  const started = performance.now()
  for (let i = 0; i < 200; i++) result.assertCurrent()
  process.stdout.write(
    JSON.stringify({ measurement: 'generated-calibration-lease-currentness-200', durationMs: performance.now() - started }) + '\n'
  )
  db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='original'").run()
  db.prepare("UPDATE notes SET ai_excluded=0 WHERE id='original'").run()
  expect(() => result.assertCurrent()).toThrow('PROSE_CALIBRATION_CHANGED')
})

it('revalidates frozen labels changed by another connection after unrelated local writes and repeated currentness checks', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation', false, 0, 256),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy, validateProsePolicy } = await api(),
    started = performance.now(),
    initialRss = process.memoryUsage().rss,
    result = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  expect(result.policy.calibration.observations).toHaveLength(256)
  expect(observed.sent).toHaveLength(512)
  const calibrationMs = performance.now() - started,
    validated = validateProsePolicy({ connection: db, vaultId }, result.policy, { assertCurrent() {} })
  if (validated.state !== 'ready') throw new Error('unexpected policy validation failure')
  db.prepare("INSERT INTO settings(key,value) VALUES('engineering-unrelated','{}')").run()
  const checking = performance.now()
  for (let i = 0; i < 1000; i++) validated.assertCurrent()
  process.stdout.write(
    JSON.stringify({
      measurement: 'generated-256-label-calibration-not-model-performance',
      cases: 256,
      atoms: 512,
      calibrationMs,
      currentness1000Ms: performance.now() - checking,
      processRssBefore: initialRss,
      processRssAfter: process.memoryUsage().rss
    }) + '\n'
  )
  const peer = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  try {
    registerPayloadFunctions(peer)
    peer.prepare('UPDATE eval_cases SET expected_answer_payload_id=NULL WHERE id=?').run(data.cases[0])
    expect(() => validated.assertCurrent()).toThrow('PROSE_CALIBRATION_CHANGED')
  } finally {
    peer.close()
  }
})

it.each(['case', 'atom', 'dataset', 'case-peer', 'atom-peer', 'dataset-peer'])(
  'stops the old lease when %s eligibility is withdrawn and restored inside one model await',
  async (target) => {
    const data = dataset('human_confirmed', 'independent_original_annotation'),
      p = profile(),
      observed = model(),
      { calibrateProsePolicy } = await api(),
      peer = target.endsWith('-peer') ? openKnowledgeConnection(join(fixture.dir, 'jiwei.db')) : null,
      writer = peer ?? db,
      count = observed.session.count
    if (peer) registerPayloadFunctions(peer)
    let changed = false
    observed.session.count = async (text) => {
      if (!changed) {
        changed = true
        if (target.startsWith('dataset')) {
          writer.prepare('UPDATE eval_datasets SET deleted_at=5 WHERE id=?').run(data.datasetId)
          writer.prepare('UPDATE eval_datasets SET deleted_at=NULL WHERE id=?').run(data.datasetId)
        } else {
          const table = target.startsWith('case') ? 'eval_cases' : 'eval_evidence_atoms',
            id =
              table === 'eval_cases'
                ? data.cases[0]
                : (
                    db.prepare('SELECT id FROM eval_evidence_atoms WHERE dataset_version_id=? LIMIT 1').get(data.versionId) as {
                      id: string
                    }
                  ).id
          writer.prepare(`UPDATE ${table} SET availability='restricted' WHERE id=?`).run(id)
          writer.prepare(`UPDATE ${table} SET availability='available' WHERE id=?`).run(id)
        }
      }
      return count(text)
    }
    const request = {
      datasetVersionId: data.versionId,
      sourceFamily: 'native_note' as const,
      locale: 'en',
      abbreviations: [],
      groupSentences: 1,
      merge: 'compatible_siblings' as const,
      profile: p,
      profileHash: payloadHash(JSON.stringify(p))
    }
    try {
      await expect(calibrateProsePolicy({ connection: db, vaultId }, request, observed.session)).rejects.toThrow(
        'PROSE_CALIBRATION_CHANGED'
      )
      expect(observed.sent).toEqual([])
      expect((await calibrateProsePolicy({ connection: db, vaultId }, request, observed.session)).state).toBe('ready')
    } finally {
      peer?.close()
    }
  }
)

it.each(['eval_datasets', 'eval_dataset_versions', 'eval_cases', 'eval_evidence_atoms'])(
  'preserves frozen-label lifecycle guards on SQL REPLACE of %s with delete triggers disabled',
  async (table) => {
    const data = dataset('human_confirmed', 'independent_original_annotation'),
      p = profile(),
      observed = model(),
      { calibrateProsePolicy, validateProsePolicy } = await api(),
      result = await calibrateProsePolicy(
        { connection: db, vaultId },
        {
          datasetVersionId: data.versionId,
          sourceFamily: 'native_note',
          locale: 'en',
          abbreviations: [],
          groupSentences: 1,
          merge: 'compatible_siblings',
          profile: p,
          profileHash: payloadHash(JSON.stringify(p))
        },
        observed.session
      )
    if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
    db.pragma('recursive_triggers=OFF')
    const id =
      table === 'eval_datasets'
        ? data.datasetId
        : table === 'eval_dataset_versions'
          ? data.versionId
          : table === 'eval_cases'
            ? data.cases[0]
            : (db.prepare('SELECT id FROM eval_evidence_atoms WHERE dataset_version_id=? LIMIT 1').get(data.versionId) as { id: string }).id
    const replace = () => db.prepare(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table} WHERE id=?`).run(id)
    if (table === 'eval_datasets') {
      replace()
      expect(() => result.assertCurrent()).toThrow('PROSE_CALIBRATION_CHANGED')
    } else {
      expect(replace).toThrow(table === 'eval_dataset_versions' ? 'DATASET_MUST_START_DRAFT' : 'RAG_STORAGE_INVARIANT')
      result.assertCurrent()
    }
    expect(validateProsePolicy({ connection: db, vaultId }, result.policy, { assertCurrent() {} }).state).toBe('ready')
    expect(db.pragma('foreign_key_check')).toEqual([])
  }
)

it('invalidates a frozen calibration version replaced through draft and then refrozen with identical metadata', async () => {
  const data = dataset('human_confirmed', 'independent_original_annotation'),
    p = profile(),
    observed = model(),
    { calibrateProsePolicy, validateProsePolicy } = await api(),
    result = await calibrateProsePolicy(
      { connection: db, vaultId },
      {
        datasetVersionId: data.versionId,
        sourceFamily: 'native_note',
        locale: 'en',
        abbreviations: [],
        groupSentences: 1,
        merge: 'compatible_siblings',
        profile: p,
        profileHash: payloadHash(JSON.stringify(p))
      },
      observed.session
    )
  if (result.state !== 'ready') throw new Error('unexpected calibration unavailability')
  db.pragma('recursive_triggers=OFF')
  const row = {
      ...(db.prepare('SELECT * FROM eval_dataset_versions WHERE id=?').get(data.versionId) as Record<string, string | number | null>),
      state: 'draft',
      frozen_at: null
    },
    columns = Object.keys(row)
  db.prepare(`INSERT OR REPLACE INTO eval_dataset_versions(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(
    ...columns.map((column) => row[column as keyof typeof row])
  )
  db.prepare("UPDATE eval_dataset_versions SET state='frozen',frozen_at=3 WHERE id=?").run(data.versionId)
  expect(() => result.assertCurrent()).toThrow('PROSE_CALIBRATION_CHANGED')
  expect(validateProsePolicy({ connection: db, vaultId }, result.policy, { assertCurrent() {} }).state).toBe('ready')
})
