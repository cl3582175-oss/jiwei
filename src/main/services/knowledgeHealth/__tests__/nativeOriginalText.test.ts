import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash } from '../../../db/derivedPayloads'
import { documentTextArtifact } from '../../parsers/documentText'
import { documentSourceIR } from '../../parsers/sourceIR'
import { createNativeArtifact, readNativeArtifact } from '../../parsers/nativeDocument'
// Keep this preview entry cold: pre-importing RepresentationStore would hide
// a persistence-base -> job policy -> request reader initialization cycle.
import { readOriginalTextLocations } from '../previewRead'

function parsed() {
  const original = '😀前言原件\r\n\r\n原件第二段😀\r含单 CR 的第二行。\r\n\r\n尾段原件',
    bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)]),
    artifact = documentTextArtifact(bytes, 'txt'),
    revisionId = uuidv7(),
    ir = documentSourceIR(artifact, {
      rootRef: { vaultId: 'native-text', entityType: 'source', entityId: 'source' },
      snapshotHash: payloadHash(bytes),
      parserProfileId: uuidv7(),
      revisionId
    })
  return { original, bytes, artifact, ir, revisionId }
}

it('cold preview entry attests actual original codepoints rather than canonical or DOM UTF16 offsets', () => {
  const { original, artifact, ir, revisionId } = parsed(),
    node = ir.nodes.find((node) => node.text?.startsWith('原件第二段'))!,
    location = node.nativeRefs[0].location,
    map = ir.sourceMaps.find((entry) => entry.nativeSpan.unitId === node.id)!
  expect(location.kind).toBe('text')
  if (location.kind !== 'text') throw new Error('ACTUAL_TEXT_LOCATION_MISSING')
  expect(location.start).toBe([...original.slice(0, original.indexOf('原件第二段'))].length)
  expect(location.start).not.toBe(original.indexOf('原件第二段'))
  expect(location.start).not.toBe(map.canonicalStart)
  expect([...original].slice(location.start, location.end).join('').replace(/\r\n?/g, '\n')).toBe(node.text)
  expect(readOriginalTextLocations(ir, artifact.bytes, revisionId)).toContainEqual(location)
})

it('does not grant an original coordinate when the artifact, source hash or revision differs', () => {
  const { artifact, ir, revisionId } = parsed(),
    changed = Buffer.from(artifact.bytes)
  changed[changed.length - 1] ^= 1
  expect(readOriginalTextLocations(ir, changed, revisionId)).toEqual([])
  expect(readOriginalTextLocations({ ...ir, snapshotHash: 'f'.repeat(64) }, artifact.bytes, revisionId)).toEqual([])
  expect(readOriginalTextLocations(ir, artifact.bytes, uuidv7())).toEqual([])
})

it('retains unknown or unverified native positions as unavailable even when the text is readable', () => {
  const { artifact, ir, revisionId } = parsed()
  for (const node of ir.nodes) for (const span of node.nativeRefs) span.location.validationStatus = 'unverified'
  expect(readOriginalTextLocations(ir, artifact.bytes, revisionId)).toEqual([])
})

it('attests separate repeated prose occurrences only through their retained original byte ranges', () => {
  const { ir, revisionId } = parsed(),
    duplicate = documentTextArtifact(Buffer.from('相同正文\n\n相同正文'), 'txt'),
    duplicateIr = documentSourceIR(duplicate, {
      rootRef: ir.rootRef,
      snapshotHash: duplicate.sourceHash,
      parserProfileId: uuidv7(),
      revisionId
    })
  expect(readOriginalTextLocations(duplicateIr, duplicate.bytes, revisionId)).toEqual([
    { kind: 'text', start: 0, end: 4, precision: 'exact', validationStatus: 'verified', revisionId },
    { kind: 'text', start: 6, end: 10, precision: 'exact', validationStatus: 'verified', revisionId }
  ])
})

it('requires retained original bytes and rechecks a parser range against those bytes', () => {
  const { artifact, ir, revisionId, bytes } = parsed(),
    payload = readNativeArtifact(artifact)
  for (const raw of [
    { ...(payload.raw as object), encoding: { sourceBytes: Buffer.from('other original') } },
    { ...(payload.raw as object), encoding: {} }
  ]) {
    const changed = createNativeArtifact('txt', bytes, payload.engine, payload.nodes, raw)
    expect(readOriginalTextLocations({ ...ir, artifactHash: changed.hash }, changed.bytes, revisionId)).toEqual([])
  }
  const body = payload.nodes.find((node) => node.text?.startsWith('原件第二段'))!
  if (body.location.kind !== 'text') throw new Error('ACTUAL_TEXT_LOCATION_MISSING')
  body.location.start++
  const changed = createNativeArtifact('txt', bytes, payload.engine, payload.nodes, payload.raw),
    changedIr = documentSourceIR(changed, { rootRef: ir.rootRef, snapshotHash: changed.sourceHash, parserProfileId: uuidv7(), revisionId })
  expect(readOriginalTextLocations(changedIr, changed.bytes, revisionId)).not.toContainEqual({ ...body.location, revisionId })
})
