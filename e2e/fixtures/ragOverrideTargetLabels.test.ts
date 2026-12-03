import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { buildNativeUnits, createNativeNoteArtifact } from '../../src/main/services/parsers/nativeUnits'
import { jsonToYState } from '../../src/main/lib/yjson'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { overrideTargetLabel } from '../../src/renderer/src/features/knowledgeHealth/overrideTargetLabels'

it('distinguishes equal text at actual parsed note positions without exposing native identity as a location', () => {
  const repeated = '相同😀定义',
    state = jsonToYState({
      type: 'doc',
      content: ['开头', repeated, '中间', repeated].map((text, index) => ({
        type: 'paragraph',
        attrs: { id: 'opaque-native-block-' + index },
        content: [{ type: 'text', text }]
      }))
    }),
    noteId = uuidv7(),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(createNativeNoteArtifact(noteId, state), {
      rootRef: { vaultId: 'label-unit', entityType: 'note', entityId: noteId },
      snapshotHash: createHash('sha256').update(state).digest('hex'),
      parserProfileId: uuidv7(),
      revisionId
    }),
    layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    choices = parsed.sourceIR.nodes
      .filter((node) => node.text === repeated)
      .map((node) => ({ span: layout.textMap.resolve(node.nativeRefs[0]).span, text: repeated })),
    before = JSON.stringify(choices),
    positionLabels = { range: (start: number, end: number) => `解析文本第 ${start}–${end} 个字符`, unavailable: '未提供可读位置' },
    labels = choices.map((choice) => overrideTargetLabel(choice, positionLabels))
  expect(choices).toHaveLength(2)
  expect(new Set(choices.map((choice) => choice.span.textRange!.start)).size).toBe(choices.length)
  expect(new Set(labels).size).toBe(choices.length)
  for (const [index, label] of labels.entries()) {
    const range = choices[index].span.textRange!
    expect(label).toContain(`解析文本第 ${range.start + 1}–${range.end} 个字符`)
    expect(label.startsWith(`解析文本第 ${range.start + 1}–${range.end} 个字符`)).toBe(true)
    expect(label).toContain(repeated)
    expect(label).not.toContain('opaque-native-block-')
    expect(label).not.toContain(choices[index].span.unitId)
  }
  expect(overrideTargetLabel({ span: { ...choices[0].span, textRange: undefined }, text: null }, positionLabels)).toBe('未提供可读位置')
  expect(JSON.stringify(choices)).toBe(before)
})
