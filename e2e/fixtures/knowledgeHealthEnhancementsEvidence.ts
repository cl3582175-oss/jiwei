/** Engineering-only adapters for an isolated native acceptance database.
 * Real Yjs bytes use the existing native parser and immutable revision writer.
 * These fixtures do not certify ordinary ingestion or provider/model quality. */
import { prepareDraftEvidence } from './knowledgeHealthDraftEvidence'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { readOpenedNoteState } from '../../src/main/services/noteStoredState'
import { v7 as uuidv7 } from 'uuid'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { storedAssetPath } from '../../src/main/services/assetPaths'
import { createKnowledgeAccess, authorizedPayloadScope } from '../../src/main/services/knowledgeHealth/access'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'
import { createNativeNoteArtifact, createRecognitionArtifact, buildNativeUnits } from '../../src/main/services/parsers/nativeUnits'
import { createSubtitleArtifact } from '../../src/main/services/parsers/subtitleUnits'
import { buildMediaUnits } from '../../src/main/services/parsers/mediaUnits'
import { parseXlsx } from '../../src/main/services/parsers/xlsx'
import type { SourceRef } from '../../src/shared/ragCore'
import { readNativeArtifact, type NativeDocumentArtifact } from '../../src/main/services/parsers/nativeDocument'
import { documentTextArtifact } from '../../src/main/services/parsers/documentText'
import { documentSourceIR } from '../../src/main/services/parsers/sourceIR'
import { deriveDocumentUnits } from '../../src/main/services/parsers/documentUnits'
import { RepresentationDrafts } from '../../src/main/services/knowledgeHealth/drafts'
import { registerRecipe } from '../../src/main/services/knowledgeHealth/processingRecipe'
import { captureOriginal, readOriginalAssetPath } from '../../src/main/services/knowledgeHealth/sourceInput'
import { LEXICAL_NORMALIZATION, LEXICAL_SERIALIZATION } from '../../src/main/lib/lexical'

export function prepareDuplicateEvidence(dbPath: string, vaultId: string, noteIds: string[]) {
  return noteIds.map((noteId) => prepareDraftEvidence(dbPath, vaultId, noteId))
}

/** Actual imported TXT bytes -> native parser -> immutable/lexical writer. The
 * disposable zero-vector active manifest only makes that retained evidence
 * readable; no health observation, score, queue receipt or model is seeded. */
export async function prepareTrendEvidence(dbPath: string, vaultId: string, sourceId: string) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    const opened = { connection, vaultId },
      store = new RepresentationStore(opened),
      access = createKnowledgeAccess(connection, vaultId),
      prepared = { ref: { vaultId, entityType: 'source' as const, entityId: sourceId }, revisionId: uuidv7() },
      original = await captureOriginal(opened, prepared.ref),
      file = readOriginalAssetPath(opened, original.proof),
      bytes = await readFile(file.path)
    if (store.active()) throw new Error('ENGINEERING_EMPTY_MANIFEST_REQUIRED')
    if (file.ext !== 'txt' || original.proof.snapshotHash !== payloadHash(bytes)) throw new Error('ACTUAL_ORIGINAL_TXT_REQUIRED')
    original.assertCurrent()
    const artifact = documentTextArtifact(bytes, 'txt'),
      engine = readNativeArtifact(artifact).engine,
      parserProfileId = uuidv7(),
      sourceIR = documentSourceIR(artifact, {
        rootRef: prepared.ref,
        snapshotHash: original.proof.snapshotHash,
        revisionId: prepared.revisionId,
        parserProfileId
      }),
      units = deriveDocumentUnits(sourceIR),
      layout = createLogicalContentLayout(sourceIR, units, prepared.revisionId)
    if (sourceIR.contentInventory.expected.state !== 'known') throw new Error('ACTUAL_MEASURED_TEXT_INVENTORY_REQUIRED')
    const permission = () => {
        const grant = access.authorize({ rootRef: prepared.ref, purpose: 'persistence', sink: { type: 'local' } }),
          scope = authorizedPayloadScope(grant),
          visible = access.visibleMetadata(prepared.ref)
        if (!scope || grant.sourceClass !== 'knowledge' || !visible || visible.private) throw new Error('RESTRICTED')
        return { ref: prepared.ref, scope, policyEpoch: access.policyStamp().epoch }
      },
      permitted = permission(),
      permissionHash = payloadHash(JSON.stringify(permitted))
    connection
      .prepare("INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,'{}',?,?)")
      .run(parserProfileId, engine.name, engine.version, payloadHash(JSON.stringify(engine)), Date.now())
    const recipe = registerRecipe(connection, { algorithm: 'native-structure', version: 2, parserProfileId, embeddingProfileId: null })
    store.writeRevision({
      revision: { vaultId, id: prepared.revisionId },
      parentRevision: null,
      sourceIR,
      artifactBytes: artifact.bytes,
      scope: permitted.scope,
      origin: 'machine',
      sourceEpoch: original.proof.sourceEpoch,
      recipeId: recipe.id,
      author: 'machine',
      reasonCode: 'ACTUAL_IMPORTED_TEXT_TREND_SAMPLE',
      units: units.map((unit) => {
        const text = layout.content(layout.bodies.get(unit.unitId)!)
        return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      }),
      projections: [],
      nativeMappings: []
    })
    const lexicalIndexId = uuidv7(),
      schemaHash = payloadHash(`rag_lexical_fts(text,identifiers,fields)/${LEXICAL_SERIALIZATION}/${LEXICAL_NORMALIZATION}`),
      strategyHash = payloadHash(JSON.stringify(['actual-native-zero-vector-trend', prepared.revisionId])),
      chunks = connection
        .prepare(
          `SELECT c.id FROM retrieval_chunk_revisions c JOIN derived_payloads p ON p.id=c.body_payload_id
        WHERE c.revision_id=? AND length(p.bytes)>0 ORDER BY c.id`
        )
        .all(prepared.revisionId) as { id: string }[]
    if (!chunks.length) throw new Error('ACTUAL_NATIVE_CONTENT_REQUIRED')
    connection
      .prepare(
        `INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at)
      VALUES(?,1,?,?,'building',?)`
      )
      .run(lexicalIndexId, schemaHash, LEXICAL_SERIALIZATION, Date.now())
    const entries = chunks.map((chunk) => {
      const id = { vaultId, id: uuidv7() }
      store.writeLexicalEntry({
        id,
        lexicalIndex: { vaultId, id: lexicalIndexId },
        chunkRevision: { vaultId, id: chunk.id },
        scope: permitted.scope
      })
      return id
    })
    connection.prepare("UPDATE lexical_index_catalog SET state='ready' WHERE id=?").run(lexicalIndexId)
    const manifest = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: null,
      roots: [{ root: prepared.ref, revision: { vaultId, id: prepared.revisionId } }],
      projectionEntries: [],
      lexicalEntries: entries,
      lexicalBinding: {
        lexicalIndexId,
        generation: 1,
        schemaHash,
        serializationVersion: LEXICAL_SERIALIZATION,
        memberHash: payloadHash(JSON.stringify(entries.map((entry) => entry.id).sort()))
      },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'ENGINEERING_NO_VECTOR_MODEL' },
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash,
      purpose: 'ingest'
    })
    store.activate(
      {
        publication: { vaultId, id: uuidv7() },
        manifest: manifest.ref,
        expectedActive: null,
        proof: {
          memberHash: manifest.memberHash,
          strategyHash,
          policyEpoch: permitted.policyEpoch,
          permissionHash,
          sourceEpochs: [{ revisionId: prepared.revisionId, epoch: original.proof.sourceEpoch }]
        },
        actor: 'engineering-native-trend-fixture',
        reasonCode: 'ACTUAL_NATIVE_TREND_READINESS',
        gateRun: null,
        preview: null,
        rollbackOf: null
      },
      {
        validate: () => {
          original.assertCurrent()
          return payloadHash(bytes) === original.proof.snapshotHash && payloadHash(JSON.stringify(permission())) === permissionHash
        }
      }
    )
    return {
      ref: prepared.ref,
      revisionId: prepared.revisionId,
      manifestId: manifest.ref.id,
      original: original.proof,
      lexicalN: manifest.lexicalEntries.length,
      projectionN: manifest.projectionEntries.length,
      vectorBinding: manifest.vectorBinding
    }
  } finally {
    connection.close()
  }
}

/** Same real original, native structural parsing and an actual saved human
 * must-separate/auxiliary draft. Only lexical manifests are built; no vector,
 * model quality, publication or active-pointer proof is manufactured. */
export async function prepareStrategyEvidence(dbPath: string, vaultId: string, noteId: string, singleNoteId: string) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    const { registerPayloadFunctions } = await import('../../src/main/db/derivedPayloads')
    registerPayloadFunctions(connection)
    const actor = (connection.prepare("SELECT value FROM meta WHERE key='user_id'").get() as { value: string }).value,
      rootRef = { vaultId, entityType: 'note' as const, entityId: noteId },
      state = readOpenedNoteState(connection, noteId),
      artifact = createNativeNoteArtifact(noteId, state),
      revisionId = uuidv7(),
      parserProfileId = uuidv7(),
      parsed = buildNativeUnits(artifact, { rootRef, snapshotHash: payloadHash(state), revisionId, parserProfileId }),
      access = createKnowledgeAccess(connection, vaultId),
      scope = authorizedPayloadScope(access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' } })),
      store = new RepresentationStore({ connection, vaultId }),
      sourceEpoch = (
        connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id=?").get(noteId) as { epoch: number }
      ).epoch
    if (!scope) throw new Error('RESTRICTED')
    connection
      .prepare(
        "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,?)"
      )
      .run(parserProfileId, payloadHash('jiwei-native-input/native-v2'), Date.now())
    const recipe = registerRecipe(connection, { algorithm: 'native-structure', version: 2, parserProfileId, embeddingProfileId: null }),
      bundleUnits = (ir: typeof parsed.sourceIR, units: typeof parsed.semanticUnits, id: string) => {
        const layout = createLogicalContentLayout(ir, units, id)
        return units.map((unit) => {
          const text = layout.content(layout.bodies.get(unit.unitId)!)
          return {
            unit,
            chunkId: uuidv7(),
            text,
            contentHash: payloadHash(text),
            stableOwner: { type: 'semantic_unit' as const, id: unit.unitId }
          }
        })
      },
      baseUnits = bundleUnits(parsed.sourceIR, parsed.semanticUnits, revisionId)
    store.writeRevision({
      revision: { vaultId, id: revisionId },
      parentRevision: null,
      sourceIR: parsed.sourceIR,
      artifactBytes: artifact.bytes,
      scope,
      origin: 'machine',
      sourceEpoch,
      recipeId: recipe.id,
      author: 'machine',
      reasonCode: 'ENGINEERING_ACTUAL_NATIVE_STRUCTURE',
      units: baseUnits,
      projections: [],
      nativeMappings: []
    })
    const layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
      node = parsed.sourceIR.nodes.find((node) => node.text?.includes('ORIGINAL_DRAFT_FACT'))
    if (!node) throw new Error('ACTUAL_NATIVE_NOTE_TEXT_REQUIRED')
    const anchor = layout.textMap.resolve(node.nativeRefs[0]).span,
      { textRange: _range, ...native } = anchor,
      cut = anchor.textRange.start + 20,
      drafts = new RepresentationDrafts(connection, vaultId, actor),
      saved = drafts.save({
        ref: rootRef,
        baseRevisionId: revisionId,
        expectedEditSequence: 0,
        patches: [
          {
            type: 'chunk_split',
            operationId: uuidv7(),
            baseRevisionId: revisionId,
            anchor,
            beforeHash: anchor.textRange.rangeHash,
            semanticUnitRef: anchor,
            splitAnchor: {
              ...native,
              location: {
                kind: 'text',
                unitId: anchor.unitId,
                start: cut,
                end: cut,
                revisionId,
                precision: 'exact',
                validationStatus: 'verified'
              }
            }
          },
          {
            type: 'aux_edit',
            operationId: uuidv7(),
            baseRevisionId: revisionId,
            anchor,
            beforeHash: anchor.textRange.rangeHash,
            unitRef: anchor,
            field: 'aliases',
            value: 'SAVED_HUMAN_AUXILIARY_ALIAS',
            origin: 'human',
            reason: 'EXPLICIT_HUMAN_ENGINEERING_INPUT'
          }
        ]
      }),
      plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
      humanRecipe = registerRecipe(connection, {
        algorithm: 'native-human-boundaries',
        version: 1,
        parserProfileId,
        embeddingProfileId: null
      }),
      humanUnits = bundleUnits(plan.sourceIR, plan.units, plan.revisionId)
    if (saved.validity !== 'valid') throw new Error('ACTUAL_VALID_HUMAN_DRAFT_REQUIRED')
    store.writeRevision({
      revision: { vaultId, id: plan.revisionId },
      parentRevision: { vaultId, id: revisionId },
      sourceIR: plan.sourceIR,
      artifactBytes: artifact.bytes,
      scope,
      origin: 'human',
      sourceEpoch,
      recipeId: humanRecipe.id,
      author: actor,
      reasonCode: 'EXPLICIT_HUMAN_BOUNDARY_AND_AUXILIARY_DRAFT',
      units: humanUnits,
      projections: [],
      nativeMappings: []
    })
    // The saved human revision retains its immutable attribution. Retire this
    // fixture's source working draft through the formal append-only operation
    // so the UI test begins with no unrelated pending source edits.
    drafts.discard({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
    const manifest = (id: string, units: typeof baseUnits, strategyHash: string) =>
      connection.transaction(() => {
        const lexicalIndexId = uuidv7(),
          schemaHash = payloadHash('engineering-actual-chunk-body-v1')
        connection
          .prepare(
            "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',?)"
          )
          .run(lexicalIndexId, schemaHash, Date.now())
        const lexicalEntries = units
          .filter((item) => item.unit.enabled && item.unit.projectionRole !== 'navigation' && item.text.trim())
          .map((item) =>
            store.writeLexicalEntry({
              id: { vaultId, id: uuidv7() },
              lexicalIndex: { vaultId, id: lexicalIndexId },
              chunkRevision: { vaultId, id: item.chunkId },
              scope
            })
          )
        return store.createManifest({
          id: { vaultId, id: uuidv7() },
          baseManifest: null,
          roots: [{ root: rootRef, revision: { vaultId, id } }],
          projectionEntries: [],
          lexicalEntries,
          lexicalBinding: {
            lexicalIndexId,
            generation: 1,
            schemaHash,
            serializationVersion: 'chunk-body-v1',
            memberHash: payloadHash(JSON.stringify(lexicalEntries.map((entry) => entry.id)))
          },
          vectorBinding: { state: 'vector_unavailable', reasonCode: 'ENGINEERING_NO_VECTOR_MODEL' },
          embeddingProfileId: null,
          compatibilityEpoch: null,
          strategyHash,
          purpose: 'ingest'
        }).ref.id
      })()
    return {
      ref: rootRef,
      actor,
      originalHash: payloadHash(state),
      left: { revisionId, manifestId: manifest(revisionId, baseUnits, recipe.hash) },
      right: { revisionId: plan.revisionId, manifestId: manifest(plan.revisionId, humanUnits, humanRecipe.hash) },
      anchorUnitId: anchor.unitId,
      humanUnitId: plan.units.find((unit) => unit.auxiliary?.some((field) => field.value === 'SAVED_HUMAN_AUXILIARY_ALIAS'))!.unitId,
      leftUnitN: baseUnits.length,
      rightUnitN: humanUnits.length,
      single: prepareDraftEvidence(dbPath, vaultId, singleNoteId),
      baseline: inspectStrategyEvidence(dbPath, [noteId, singleNoteId])
    }
  } finally {
    connection.close()
  }
}

export function inspectStrategyEvidence(dbPath: string, noteIds: string[]) {
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const changesBefore = db.prepare('SELECT total_changes() n').get()
    return {
      originals: noteIds.map((id) => ({ id, hash: payloadHash(readOpenedNoteState(db, id)) })),
      activeHash: payloadHash(JSON.stringify(db.prepare('SELECT * FROM active_index ORDER BY key').all())),
      publicationN: (db.prepare('SELECT count(*) n FROM index_publications').get() as { n: number }).n,
      modelAttempts: (db.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n,
      changesBefore,
      changesAfter: db.prepare('SELECT total_changes() n').get()
    }
  } finally {
    db.close()
  }
}

/** A real zero-time-budget retrieval, owned and retained by the production
 * request/retrieval/chat/trace writers. No channel event or send is invented. */
export async function prepareUnsearchedCoverageTrace(vaultId: string, rootRef: SourceRef) {
  const { openDatabase, getSqlite, closeDatabase } = await import('../../src/main/db'),
    { chatStorage } = await import('../../src/main/services/ai/chatStorage'),
    { createRequestReadSession } = await import('../../src/main/services/ai/requestReadSession'),
    { beginChatTrace } = await import('../../src/main/services/knowledgeHealth/traces'),
    { retrieve } = await import('../../src/main/services/ai/retrieve'),
    { inspectReadingEvidence } = await import('../../src/main/services/knowledgeHealth/evidence'),
    { captureEvidenceDependencies } = await import('../../src/main/services/ai/evidenceDependencies')
  await openDatabase()
  try {
    const connection = getSqlite(),
      storage = chatStorage(connection),
      conversationId = uuidv7(),
      userMessageId = uuidv7(),
      messageId = uuidv7(),
      now = Date.now(),
      question = 'TRACE-SOURCE-017的响应时间和保修期限；TRACE-SOURCE-018的响应时间和金额。'
    storage.insertConversation({ id: conversationId, title: 'Q7 intentionally unsearched request', createdAt: now, updatedAt: now })
    storage.insertMessage({
      id: userMessageId,
      conversationId,
      role: 'user',
      content: question,
      status: 'done',
      createdAt: now,
      updatedAt: now
    })
    storage.insertMessage({
      id: messageId,
      conversationId,
      role: 'assistant',
      content: '',
      context: JSON.stringify({ userMessageId }),
      status: 'streaming',
      createdAt: now + 1,
      updatedAt: now + 1
    })
    const stop = storage.beginOutput(messageId, new AbortController()),
      session = createRequestReadSession(
        { connection, vaultId },
        {
          conversationId,
          requestedHardScope: [rootRef],
          currentSupplements: [],
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: []
        },
        { query: { text: question, ref: userMessageId } }
      ),
      trace = beginChatTrace(session, messageId, payloadHash('engineering-intentionally-no-retrieval-or-transport'), () => [rootRef])
    try {
      const retrieval = await retrieve(question, { type: 'items', notes: [], sources: [rootRef.entityId] }, 8, {}, null, undefined, {
        readSession: session,
        deadline: performance.now(),
        traceSink: { emit: (event) => trace.retrieval(event) }
      })
      if (retrieval.hits.length) throw new Error('ZERO_TIME_BUDGET_MUST_NOT_INVENT_RETURNED_EVIDENCE')
      const readingInspection = inspectReadingEvidence(session, [], null),
        evidenceDependencies = captureEvidenceDependencies(session, messageId, [])
      const receipt = trace.finish('stopped')
      storage.updateMessage(messageId, {
        context: JSON.stringify({
          userMessageId,
          knowledgeTrace: receipt,
          evidenceDependencies,
          evidenceCoverage: { inputBasis: 'accepted_transport', readingInspection }
        })
      })
      // Generated context is volatile until the actual output owner settles.
      // A direct status update would leave only the original SQL context and
      // make the persisted trace unreachable from the real chat entry point.
      storage.finishOutput(messageId, { status: 'stopped', updatedAt: Date.now() })
      const finished = storage.message(messageId)
      if (finished?.status !== 'stopped' || JSON.parse(finished.context ?? '{}').knowledgeTrace?.runId !== receipt.runId)
        throw new Error('ACTUAL_TRACE_OUTPUT_RECEIPT_NOT_COMMITTED')
      return { vaultId, conversationId, messageId, runId: receipt.runId, question, retrieval }
    } finally {
      session.release()
      stop()
    }
  } finally {
    closeDatabase()
  }
}

/** A real storage-level strategy candidate over the exact same retained source
 * revision and profile. Members are actual native chunks/projections. It does
 * not activate a manifest, insert an evaluation cell or supply a model score. */
export function prepareExperimentSubset(dbPath: string, vaultId: string, sourceId: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(db)
    const store = new RepresentationStore({ connection: db, vaultId }),
      active = store.active()
    if (!active) throw new Error('ACTUAL_ACTIVE_NATIVE_INDEX_REQUIRED')
    const base = store.getManifest(active.manifest)
    if (base.roots.length !== 1 || base.roots[0].rootType !== 'source' || base.roots[0].rootId !== sourceId)
      throw new Error('ACTUAL_SINGLE_ORIGINAL_MANIFEST_REQUIRED')
    const members = db
      .prepare(
        `SELECT e.id,c.id chunk_id,c.content_hash,p.bytes FROM manifest_lexical_members m
      JOIN lexical_index_entries e ON e.id=m.lexical_entry_id JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
      JOIN derived_payloads p ON p.id=c.body_payload_id WHERE m.manifest_id=? ORDER BY e.id`
      )
      .all(base.ref.id) as { id: string; chunk_id: string; content_hash: string; bytes: Buffer }[]
    const kept = members.filter((member) => {
      if (payloadHash(member.bytes) !== member.content_hash) throw new Error('ACTUAL_LEXICAL_BODY_HASH_REQUIRED')
      const text = member.bytes.toString()
      return text.includes('PRESSURE_ROW') && !text.includes('THERMAL_ROW')
    })
    if (!kept.length || kept.length === members.length) throw new Error('ACTUAL_SEPARATE_NATIVE_CONTENT_UNITS_REQUIRED')
    const chunkIds = JSON.stringify(kept.map((member) => member.chunk_id)),
      projections = db
        .prepare(
          `SELECT e.id FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id
        WHERE m.manifest_id=? AND e.chunk_revision_id IN(SELECT value FROM json_each(?)) ORDER BY e.id`
        )
        .all(base.ref.id, chunkIds) as { id: string }[],
      lexicalIds = kept.map((member) => member.id).sort(),
      projectionIds = projections.map((entry) => entry.id).sort(),
      vectorBinding =
        base.vectorBinding.state === 'available'
          ? { ...base.vectorBinding, memberHash: payloadHash(JSON.stringify(projectionIds)) }
          : base.vectorBinding
    if (base.vectorBinding.state === 'available' && !projections.length) throw new Error('ACTUAL_PROFILE_BOUND_PROJECTIONS_REQUIRED')
    const subset = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: base.ref,
      roots: base.roots.map((root) => ({
        root: { vaultId, entityType: 'source', entityId: root.rootId },
        revision: { vaultId, id: root.revisionId }
      })),
      lexicalEntries: lexicalIds.map((id) => ({ vaultId, id })),
      projectionEntries: projectionIds.map((id) => ({ vaultId, id })),
      lexicalBinding: { ...base.lexicalBinding, memberHash: payloadHash(JSON.stringify(lexicalIds)) },
      vectorBinding,
      embeddingProfileId: base.embeddingProfileId,
      compatibilityEpoch: base.compatibilityEpoch,
      strategyHash: payloadHash(JSON.stringify(['actual-native-member-subset', base.ref.id, lexicalIds, projectionIds])),
      purpose: 'ingest'
    })
    return {
      baseManifestId: base.ref.id,
      subsetManifestId: subset.ref.id,
      revisionId: base.roots[0].revisionId,
      originalLexicalN: members.length,
      subsetLexicalN: lexicalIds.length,
      subsetProjectionN: projectionIds.length,
      embeddingProfileId: base.embeddingProfileId,
      baseline: inspectExperimentEvidence(dbPath)
    }
  } finally {
    db.close()
  }
}

/** Independent metadata-only observation; no run/result/score writer. */
export function inspectExperimentEvidence(dbPath: string) {
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const changesBefore = db.prepare('SELECT total_changes() n').get(),
      plans = db
        .prepare('SELECT id,dataset_hash,plan_hash,matrix_hash,configurations,frozen_at FROM eval_plans ORDER BY created_at,id')
        .all() as { id: string; dataset_hash: string; plan_hash: string; matrix_hash: string; configurations: string; frozen_at: number }[]
    return {
      activeHash: payloadHash(JSON.stringify(db.prepare('SELECT * FROM active_index ORDER BY key').all())),
      publicationN: (db.prepare('SELECT count(*) n FROM index_publications').get() as { n: number }).n,
      plans: plans.map((plan) => ({
        ...plan,
        storedRowHash: payloadHash(JSON.stringify(plan)),
        storedMatrixHash: payloadHash(
          JSON.stringify(db.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(plan.id))
        )
      })),
      runs: db.prepare('SELECT id,eval_plan_id,job_id,status FROM eval_runs ORDER BY rowid').all() as {
        id: string
        eval_plan_id: string
        job_id: string
        status: string
      }[],
      modelAttempts: (db.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n,
      changesBefore,
      changesAfter: db.prepare('SELECT total_changes() n').get()
    }
  } finally {
    db.close()
  }
}

/** Real imported originals go through the native parser and immutable writer.
 * The recognition rows below are explicitly controlled retained input records;
 * no OCR/ASR/model execution or success receipt is represented by this helper. */
export async function prepareMultimodalEvidence(
  dbPath: string,
  vaultId: string,
  sourceIds: { sheet: string; subtitles: string; recognition: string },
  plainNoteId: string
) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    const { registerPayloadFunctions } = await import('../../src/main/db/derivedPayloads')
    registerPayloadFunctions(connection)
    const retain = async (id: string, kind: keyof typeof sourceIds) => {
      const rootRef: SourceRef = { vaultId, entityType: 'source', entityId: id },
        source = connection
          .prepare('SELECT s.asset_id,a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=? AND s.deleted_at IS NULL')
          .get(id) as { asset_id: string; ext: string },
        sourcePath = storedAssetPath(join(dirname(dbPath), 'assets'), source.asset_id, source.ext),
        bytes = await readFile(sourcePath),
        revisionId = uuidv7(),
        parserProfileId = uuidv7(),
        context = { rootRef, snapshotHash: payloadHash(bytes), revisionId, parserProfileId }
      let artifact: NativeDocumentArtifact, parsed: ReturnType<typeof buildNativeUnits>
      if (kind === 'sheet') {
        const result = await parseXlsx(sourcePath, { nativeArtifact: true, tableStructure: true, sourceIRContext: context })
        if (!result.sourceIR || !result.semanticUnits) throw new Error('ACTUAL_NATIVE_TABLE_REQUIRED')
        artifact = result.nativeArtifact
        parsed = { sourceIR: result.sourceIR, semanticUnits: result.semanticUnits }
      } else if (kind === 'subtitles') {
        artifact = createSubtitleArtifact(bytes, 'srt')
        parsed = buildMediaUnits(artifact, context)
      } else {
        artifact = createRecognitionArtifact(id, bytes, {
          pages: [
            {
              page: 1,
              need: 'scan',
              status: 'done',
              engine: 'controlled-retained-extraction-input-not-an-engine-run',
              text: 'CONTROLLED_RETAINED_EXTRACTED_TEXT',
              blocks: null,
              updatedAt: Date.now()
            },
            {
              page: 1,
              need: 'figure',
              status: 'done',
              engine: 'controlled-retained-inference-input-not-a-model-run',
              text: 'CONTROLLED_RETAINED_MODEL_DESCRIPTION_UNVERIFIED',
              blocks: null,
              updatedAt: Date.now()
            }
          ]
        })
        parsed = buildNativeUnits(artifact, context)
      }
      return connection.transaction(() => {
        const access = createKnowledgeAccess(connection, vaultId),
          scope = authorizedPayloadScope(access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' } })),
          sourceEpoch = (
            connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(id) as { epoch: number }
          ).epoch,
          layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId)
        if (!scope) throw new Error('RESTRICTED')
        connection
          .prepare(
            "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'engineering-native-input','native-v2','{}',?,?)"
          )
          .run(parserProfileId, payloadHash(artifact.bytes), Date.now())
        new RepresentationStore({ connection, vaultId }).writeRevision({
          revision: { vaultId, id: revisionId },
          parentRevision: null,
          sourceIR: parsed.sourceIR,
          artifactBytes: artifact.bytes,
          scope,
          origin: 'machine',
          sourceEpoch,
          recipeId: uuidv7(),
          author: 'machine',
          reasonCode: kind === 'recognition' ? 'CONTROLLED_RETAINED_INPUT_NOT_MODEL_EXECUTION' : 'ENGINEERING_ACTUAL_NATIVE_PARSE',
          units: parsed.semanticUnits.map((unit) => {
            const text = layout.content(layout.bodies.get(unit.unitId)!)
            return {
              unit,
              chunkId: uuidv7(),
              text,
              contentHash: payloadHash(text),
              stableOwner: { type: 'semantic_unit', id: unit.unitId }
            }
          }),
          projections: [],
          nativeMappings: []
        })
        return { ref: rootRef, revisionId, originalHash: payloadHash(bytes) }
      })()
    }
    return {
      sheet: await retain(sourceIds.sheet, 'sheet'),
      subtitles: await retain(sourceIds.subtitles, 'subtitles'),
      recognition: await retain(sourceIds.recognition, 'recognition'),
      plain: prepareDraftEvidence(dbPath, vaultId, plainNoteId),
      modelAttempts: (connection.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n
    }
  } finally {
    connection.close()
  }
}
export function inspectDuplicateEvidence(dbPath: string, noteIds: string[]) {
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const before = db.prepare('SELECT total_changes() n').get()
    return {
      connectionReadOnly: db.readonly,
      changesBefore: before,
      originals: noteIds.map((id) => ({ id, yjsHash: payloadHash(readOpenedNoteState(db, id)) })),
      liveNotes: db
        .prepare('SELECT count(*) n FROM notes WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL')
        .get(JSON.stringify(noteIds)) as { n: number },
      groups: db
        .prepare(
          'SELECT b.id,b.availability,(SELECT max(version) FROM similarity_review_events e WHERE e.group_id=b.id) version FROM similarity_group_bindings b ORDER BY b.id'
        )
        .all(),
      members: db
        .prepare('SELECT id,group_id,root_type,root_id,revision_id,chunk_id,unit_id FROM similarity_group_members ORDER BY group_id,id')
        .all(),
      groupPayloads: (
        db
          .prepare(
            "SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='artifact' AND json_extract(scope_key,'$[1]') GLOB 'similarity_group:*'"
          )
          .get() as { n: number }
      ).n,
      previewPayloads: (
        db.prepare("SELECT count(*) n FROM change_previews WHERE action='similarity_review' AND impact_payload_id IS NOT NULL").get() as {
          n: number
        }
      ).n,
      modelAttempts: (db.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n,
      changesAfter: db.prepare('SELECT total_changes() n').get()
    }
  } finally {
    db.close()
  }
}
