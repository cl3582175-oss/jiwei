import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { randomUUID } from 'node:crypto'
import { assertRepresentationIdentity } from '../previewIdentity'
import type { RepresentationView } from '../knowledgeHealth'
const revision = uuidv7()
function capture(id = uuidv7()): RepresentationView {
  return {
    ref: { vaultId: 'vault', entityType: 'source', entityId: 'legacy' },
    revisionId: null,
    identity: { kind: 'captured_current', captureId: id, snapshotHash: 'a'.repeat(64) },
    previewId: id,
    reading: {
      title: 'title',
      format: 'document',
      rows: [{ id: 'legacy-segment', kind: 'paragraph', text: 'body', location: null }],
      original: { state: 'unavailable', reasonCode: 'NO_ORIGINAL' }
    },
    view: 'machine',
    state: 'available',
    capabilities: {
      parse: { status: 'supported' },
      preview: { status: 'supported' },
      locate: { status: 'partial', reasonCode: 'CURRENT_ONLY' },
      edit: { status: 'unavailable', reasonCode: 'READ_ONLY' }
    },
    precision: 'unit',
    units: { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: 'NO_REPRESENTATION' } },
    projections: [],
    sourceIR: null,
    coverage: [],
    reasonCode: 'CURRENT_CAPTURE'
  }
}
it('requires actual UUIDv7 capture and preview identity at the output boundary', () => {
  expect(() => assertRepresentationIdentity(capture(randomUUID()))).toThrow()
  expect(() => assertRepresentationIdentity(capture())).not.toThrow()
})
it('rejects captured-current evidence carrying durable revision identity and unavailable evidence carrying body', () => {
  const current = capture()
  current.revisionId = revision
  expect(() => assertRepresentationIdentity(current)).toThrow('INVALID_PREVIEW_IDENTITY')
  const unavailable = capture()
  unavailable.identity = { kind: 'unavailable' }
  expect(() => assertRepresentationIdentity(unavailable)).toThrow('INVALID_PREVIEW_IDENTITY')
  const immutable = capture()
  immutable.identity = { kind: 'immutable_revision', revisionId: revision, snapshotHash: 'a'.repeat(64) }
  immutable.revisionId = uuidv7()
  expect(() => assertRepresentationIdentity(immutable)).toThrow('INVALID_PREVIEW_IDENTITY')
})
it('does not expose logical bodies through an unbound current capture', () => {
  const view = capture()
  view.unitTexts = [{ unitId: uuidv7(), text: 'immutable body requires a bound revision' }]
  expect(() => assertRepresentationIdentity(view)).toThrow('INVALID_PREVIEW_IDENTITY')
})
it('does not label unverified native facts as an original file structure', () => {
  const view = capture()
  view.reading!.nativeTable = {
    basis: 'original_native_structure',
    format: 'xlsx',
    sourceSnapshotHash: 'a'.repeat(64),
    artifactHash: 'b'.repeat(64),
    cells: [],
    unlocatedCells: []
  }
  expect(() => assertRepresentationIdentity(view)).toThrow('INVALID_PREVIEW_IDENTITY')
  view.identity = { kind: 'immutable_revision', revisionId: revision, snapshotHash: 'a'.repeat(64) }
  view.revisionId = revision
  expect(() => assertRepresentationIdentity(view)).toThrow('INVALID_PREVIEW_IDENTITY')
})
