import { expect, it } from 'vitest'
import { EvidenceDependencyGraphSchema } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { f, settle, source, start } from './digestFixture'
import { canUseNote } from '../notePrivacy'
import { noteEvidenceDependencyGraphs } from '../ai/evidenceDependencies'

function cache() {
  return (f.sql!.prepare('SELECT bytes FROM derived_payloads').all() as { bytes: Buffer }[])
    .map(({ bytes }) => JSON.parse(bytes.toString()))
    .filter((value) => value.points || value.ops)
}

it('T056 retains each actual map input and parent artifact through cached reduce, proposal delivery and later source revocation', async () => {
  const ids = await source(false, 2)
  f.sql!.exec("CREATE TRIGGER controlled_delivery_block BEFORE INSERT ON proposals BEGIN SELECT RAISE(ABORT,'database is busy'); END")
  const { jobId, noteId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  expect(f.calls).toHaveLength(3)
  const cached = cache(),
    maps = cached.filter((value) => value.points),
    reduce = cached.find((value) => value.ops),
    graphs = maps.map((value) => EvidenceDependencyGraphSchema.parse(value.evidenceDependencies))
  expect(graphs).toHaveLength(2)
  for (const [index, graph] of graphs.entries()) {
    const original = (f.sql!.prepare('SELECT text FROM source_segments WHERE id=?').get(ids[index]) as { text: string }).text
    expect(graph.completeness).toBe('complete')
    expect(graph.dependencies).toHaveLength(1)
    expect(graph.dependencies[0].parent).toMatchObject({
      type: 'snapshot',
      rootRef: { vaultId: 'fixture', entityType: 'source', entityId: 'source' },
      bindingKind: 'transient_snapshot',
      originalTextHash: payloadHash(original)
    })
    expect(JSON.stringify(graph)).not.toContain(original)
  }
  const finalGraph = EvidenceDependencyGraphSchema.parse(reduce.evidenceDependencies)
  expect(
    finalGraph.dependencies.filter((dependency) => dependency.parent.type === 'artifact').map((dependency) => dependency.parent)
  ).toEqual(graphs.map((graph) => ({ type: 'artifact', artifactRef: graph.artifactRef })))
  expect(finalGraph.dependencies.filter((dependency) => dependency.parent.type === 'snapshot')).toHaveLength(2)
  const calls = f.calls.length
  f.sql!.exec('DROP TRIGGER controlled_delivery_block')
  ;(await import('../jobs')).retryJob(jobId)
  expect((await settle(jobId)).status).toBe('done')
  expect(f.calls).toHaveLength(calls)
  const stored = noteEvidenceDependencyGraphs(f.sql!, noteId)
  expect(stored).toHaveLength(1)
  expect(
    stored[0].dependencies.some(
      (dependency) => dependency.parent.type === 'artifact' && dependency.parent.artifactRef === finalGraph.artifactRef
    )
  ).toBe(true)
  expect(canUseNote(noteId, null, f.sql!)).toBe(true)
  const local = f.sql!.prepare('SELECT ops FROM proposals WHERE note_id=?').get(noteId)
  f.sql!.exec("UPDATE sources SET ai_excluded=1 WHERE id='source'")
  expect(canUseNote(noteId, null, f.sql!)).toBe(false)
  expect(f.sql!.prepare('SELECT ops FROM proposals WHERE note_id=?').get(noteId)).toEqual(local)
})

it('T056 keeps all map roots through intermediate compression even when the rendered points cite only a subset', async () => {
  const ids = await source(false, 12)
  f.context = 16384
  f.pointsPerMap = 12
  f.sql!.exec("CREATE TRIGGER controlled_delivery_block BEFORE INSERT ON proposals BEGIN SELECT RAISE(ABORT,'database is busy'); END")
  const { jobId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  expect(f.calls.length).toBeGreaterThan(13)
  const cached = cache(),
    nodes = cached.filter((value) => value.points),
    graphs = nodes.map((value) => EvidenceDependencyGraphSchema.parse(value.evidenceDependencies)),
    compressed = graphs.filter((graph) => graph.dependencies.some((dependency) => dependency.parent.type === 'artifact')),
    finalGraph = EvidenceDependencyGraphSchema.parse(cached.find((value) => value.ops).evidenceDependencies)
  expect(compressed.length).toBeGreaterThan(0)
  for (const graph of compressed)
    for (const parent of graph.dependencies.filter((dependency) => dependency.parent.type === 'artifact'))
      expect(graphs.some((node) => parent.parent.type === 'artifact' && node.artifactRef === parent.parent.artifactRef)).toBe(true)
  const actualHashes = new Set(
    finalGraph.dependencies.flatMap((dependency) => (dependency.parent.type === 'snapshot' ? [dependency.parent.originalTextHash] : []))
  )
  expect(actualHashes).toEqual(
    new Set(ids.map((id) => payloadHash((f.sql!.prepare('SELECT text FROM source_segments WHERE id=?').get(id) as { text: string }).text)))
  )
}, 15000)

it('T056 rolls back proposal and Yjs dependency delivery together, then retries the actual cached output without another model call', async () => {
  await source(false)
  f.sql!.exec(
    "CREATE TRIGGER controlled_graph_block BEFORE UPDATE ON proposals WHEN json_type(NEW.ops,'$.evidenceDependencies') IS NOT NULL BEGIN SELECT RAISE(ABORT,'database is busy'); END"
  )
  const { jobId, noteId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
  expect(f.sql!.prepare('SELECT count(*) n FROM note_updates').get()).toEqual({ n: 0 })
  const calls = f.calls.length
  f.sql!.exec('DROP TRIGGER controlled_graph_block')
  ;(await import('../jobs')).retryJob(jobId)
  expect((await settle(jobId)).status).toBe('done')
  expect(f.calls).toHaveLength(calls)
  expect(noteEvidenceDependencyGraphs(f.sql!, noteId)).toHaveLength(1)
})
