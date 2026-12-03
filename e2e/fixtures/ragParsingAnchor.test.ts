import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { createRecognitionArtifact, buildNativeUnits } from '../../src/main/services/parsers/nativeUnits'
import { nativeHash } from '../../src/main/services/parsers/nativeDocument'
import { parsingAnchor } from '../../src/renderer/src/features/knowledgeHealth/parsingModel'

it('chooses a verified cache record for editing without rewriting the original unverified page geometry or requested range', async () => {
  const bytes = Buffer.from('original image identity for editor anchor validation'),
    artifact = createRecognitionArtifact('source', bytes, {
      pages: [
        {
          page: 1,
          need: 'scan',
          status: 'done',
          engine: 'local:observed-model',
          text: 'Actual cached record 😀',
          blocks: null,
          updatedAt: 1
        }
      ]
    }),
    result = buildNativeUnits(artifact, {
      rootRef: { vaultId: 'editor-anchor', entityType: 'source', entityId: 'source' },
      snapshotHash: nativeHash(bytes),
      parserProfileId: uuidv7(),
      revisionId: uuidv7()
    }),
    node = result.sourceIR.nodes.find((node) => node.text === 'Actual cached record 😀')!,
    originalGeometry = structuredClone(node.nativeRefs[0]),
    fromNode = await parsingAnchor(result.sourceIR, node)
  expect(fromNode.span.location).toMatchObject({ kind: 'native', validationStatus: 'verified', precision: 'unit' })
  expect(node.nativeRefs[0]).toEqual(originalGeometry)
  expect(originalGeometry.location).toMatchObject({ kind: 'page', validationStatus: 'unverified' })
  const fromRange = await parsingAnchor(result.sourceIR, { ...originalGeometry, textRange: fromNode.span.textRange })
  expect(fromRange.span.location).toEqual(fromNode.span.location)
  expect(fromRange.span.textRange).toEqual(fromNode.span.textRange)
  expect(fromRange.text).toBe('Actual cached record 😀')
})

it('uses the captured original page for preview navigation while retaining the record as the editing anchor', async () => {
  const module = await import('../../src/renderer/src/features/knowledgeHealth/parsingModel')
  expect(module.parsingPreviewAnchor).toBeTypeOf('function')
  const bytes = Buffer.from('original frame-bound image'),
    artifact = createRecognitionArtifact('source', bytes, {
      pages: [
        {
          page: 1,
          need: 'scan',
          status: 'done',
          engine: 'local:observed',
          text: 'Actual OCR text',
          blocks: null,
          updatedAt: 1,
          inputFrame: JSON.stringify({
            version: 1,
            sourceHash: nativeHash(bytes),
            page: 1,
            renderer: 'electron-native-image-v1',
            raster: { sha256: 'a'.repeat(64), width: 640, height: 480 }
          })
        }
      ]
    }),
    result = buildNativeUnits(artifact, {
      rootRef: { vaultId: 'preview-anchor', entityType: 'source', entityId: 'source' },
      snapshotHash: nativeHash(bytes),
      parserProfileId: uuidv7(),
      revisionId: uuidv7()
    }),
    node = result.sourceIR.nodes.find((node) => node.text === 'Actual OCR text')!,
    before = JSON.stringify(node),
    preview = module.parsingPreviewAnchor(node),
    editable = await parsingAnchor(result.sourceIR, node)
  expect(preview.location).toMatchObject({ kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' })
  expect('rects' in preview.location).toBe(false)
  expect(editable.span.location.kind).toBe('native')
  expect(JSON.stringify(node)).toBe(before)
  const legacy = { ...node, nativeRefs: node.nativeRefs.filter((ref) => ref !== preview) }
  expect(module.parsingPreviewAnchor(legacy)).toBe(legacy.nativeRefs[0])
})
