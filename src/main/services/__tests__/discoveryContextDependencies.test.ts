import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  net: {
    fetch: () => {
      throw new Error('Context snapshots must not make network requests')
    }
  },
  nativeTheme: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { newId } from '../../lib/ids'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureRootMetadataDependencies, historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { saveGoal } from '../progress'
import { phaseSave } from '../plan/phases'
import { recordConcept } from '../learner'
import { createNote } from '../notes'
import { discoveryContext } from '../discover/context'
import { stopJobsAndWait } from '../jobs'
import { sealPhaseEvidence, capturePhaseEvidence } from '../plan/phaseEvidence'
import { goalPhases } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { profileDb } from '../../db/profile'
import { onMainEvent } from '../../events'

const vaultId = 'discovery-context-fixture'
let db: Database.Database
function graph() {
  return captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId, entityType: 'source', entityId: 'parent' },
    { view: 'context-parent' }
  )
}
function revoke() {
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
}
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-discovery-context-'))
  mkdirSync(join(fixture.directory, 'data'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: vaultId, name: 'Context', path: join(fixture.directory, 'data') }]
    })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  fixture.connection = db
  fixture.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('parent','Original','file',1,1,1)").run()
})
afterEach(async () => {
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('T056 discovery context omits a derived direction after its actual ancestor is revoked', () => {
  const goal = saveGoal({ title: 'DERIVED_DIRECTION_SENTINEL', description: 'Derived details' }, graph())
  expect(discoveryContext().facts.directions.map((g) => g.id)).toContain(goal.id)
  revoke()
  expect(JSON.stringify(discoveryContext().facts)).not.toContain('DERIVED_DIRECTION_SENTINEL')
  expect(db.prepare('SELECT title FROM goals WHERE id=?').get(goal.id)).toEqual({ title: 'DERIVED_DIRECTION_SENTINEL' })
})

it('T056 a legacy direction is locally retained without becoming an authenticated discovery input', () => {
  db.prepare("INSERT INTO goals(id,title,created_at,updated_at) VALUES('legacy','LEGACY_DIRECTION_SENTINEL',1,1)").run()
  expect(JSON.stringify(discoveryContext().facts)).not.toContain('LEGACY_DIRECTION_SENTINEL')
})

it('T056 new authored phases remain usable while legacy phase edits cannot erase unknown ancestry', () => {
  const goal = saveGoal({ title: 'Authored direction' }),
    phase = phaseSave({ goalId: goal.id, title: 'Authored phase', startAt: 1, endAt: 2 })
  expect(discoveryContext().facts.directions[0].phases.map((p) => p.title)).toContain(phase.title)
  db.prepare(
    "INSERT INTO goal_phases(id,goal_id,title,origin,start_at,end_at,created_at,updated_at) VALUES('legacy-phase',?,'LEGACY_PHASE_SENTINEL','ai',1,2,1,1)"
  ).run(goal.id)
  expect(JSON.stringify(discoveryContext().facts)).not.toContain('LEGACY_PHASE_SENTINEL')
  phaseSave({ id: 'legacy-phase', goalId: goal.id, title: 'EDITED_LEGACY_PHASE_SENTINEL', startAt: 1, endAt: 2 })
  expect(JSON.stringify(discoveryContext().facts)).not.toContain('EDITED_LEGACY_PHASE_SENTINEL')
})

it('T056 concept name matching an unrelated allowed note never replaces its own actual provenance', () => {
  const note = createNote({ title: 'CONCEPT_SENTINEL' })
  expect(note.title).toBe('CONCEPT_SENTINEL')
  recordConcept('CONCEPT_SENTINEL', 'asked', { vaultId, evidenceDependencies: graph() })
  expect(discoveryContext().facts.concepts.map((c) => c.name)).toContain('CONCEPT_SENTINEL')
  revoke()
  expect(discoveryContext().facts.concepts).toEqual([])
  expect(discoveryContext().facts.known.map((n) => n.title)).toContain('CONCEPT_SENTINEL')
})

it('T056 a discovery snapshot carries every known root and freezes raw title and provenance state', () => {
  const note = createNote({ title: 'Known original' }),
    context = discoveryContext(),
    captured = context as typeof context & { evidenceDependencies: unknown; assertCurrent(): void }
  expect(JSON.stringify(captured.evidenceDependencies)).toContain(note.id)
  expect(JSON.stringify(captured.evidenceDependencies)).toContain('parent')
  expect(historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: captured.evidenceDependencies }), '', db)).toBe(true)
  db.prepare('UPDATE notes SET title=? WHERE id=?').run('CHANGED_WITHOUT_TIMESTAMP_SENTINEL', note.id)
  expect(() => captured.assertCurrent()).toThrow()
})

it('T056 raw contributing concept event changes retire a frozen snapshot even when its visible aggregate is unchanged', () => {
  createNote({ title: 'CONCEPT_SENTINEL' })
  const concept = recordConcept('CONCEPT_SENTINEL', 'asked', { vaultId, evidenceDependencies: graph() })!,
    context = discoveryContext()
  expect(discoveryContext().signature).toBe(context.signature)
  context.assertCurrent()
  profileDb().prepare("UPDATE concept_events SET evidence='{}' WHERE concept_id=?").run(concept.id)
  expect(() => context.assertCurrent()).toThrow()
})

it('T056 authored edits to a bound phase preserve its actual generation ancestry', () => {
  const goal = saveGoal({ title: 'Direction' }),
    phase = phaseSave({ goalId: goal.id, title: 'Derived phase', startAt: 1, endAt: 2 }),
    previous = fixture.db!.select().from(goalPhases).where(eq(goalPhases.id, phase.id)).get()!
  fixture.db!.transaction(() => sealPhaseEvidence(phase.id, previous, graph()))
  phaseSave({ id: phase.id, goalId: goal.id, title: 'Edited derived phase', startAt: 1, endAt: 2 })
  expect(capturePhaseEvidence(phase.id)).not.toBeNull()
  revoke()
  expect(capturePhaseEvidence(phase.id)).toBeNull()
  expect(discoveryContext().facts.directions[0].phases).toEqual([])
})

it('T056 a phase receipt failure rolls back the phase and emits no success event', () => {
  const goal = saveGoal({ title: 'Direction' }),
    events: unknown[] = [],
    stop = onMainEvent('plan:changed', () => {
      events.push(true)
    })
  try {
    db.exec(
      "CREATE TEMP TRIGGER fail_phase BEFORE INSERT ON meta WHEN NEW.key LIKE 'phase-evidence:%' BEGIN SELECT RAISE(ABORT,'phase evidence failure'); END"
    )
    expect(() => phaseSave({ goalId: goal.id, title: 'Failed phase', startAt: 1, endAt: 2 })).toThrow('phase evidence failure')
    expect(db.prepare('SELECT count(*) n FROM goal_phases').get()).toEqual({ n: 0 })
    expect(events).toEqual([])
  } finally {
    stop()
  }
})
