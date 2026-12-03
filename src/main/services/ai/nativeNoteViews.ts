import type { DocNode, SelectedTextView } from '@shared/types'
import { MindmapDataSchema } from '@shared/embeds/mindmap'
import { embedText } from '@shared/embeds'
import { nodeText } from '../../lib/derive'
import { nodesToMarkdown } from '../../lib/markdown'
import {
  NATIVE_SNAPSHOT_MAX_BYTES,
  NATIVE_SNAPSHOT_MAX_UNITS,
  NativeSnapshotLimitError,
  type CapturedNoteText
} from '../nativeReadSnapshot'
import type { EvidenceTextUnit } from './evidenceReader'

export interface NativeNoteViewSelection {
  textView: Exclude<SelectedTextView, 'plain_text'>
  unitId: string
}

/** Native IDs remain the captured document's actual IDs. Ambiguous IDs never
 * authorize a first-match replacement, and anonymous nodes get no invented ID. */
export function findNativeNoteNode(doc: { content?: DocNode[] }, id: string) {
  const stack = [...(doc.content ?? [])].reverse().map((node) => ({ node, row: null as DocNode | null }))
  let found: { node: DocNode; row: DocNode | null } | null = null,
    units = 0
  while (stack.length) {
    const entry = stack.pop()!,
      { node, row } = entry
    if (typeof node.attrs?.id === 'string' && node.attrs.id && ++units > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
    if (node.attrs?.id === id) {
      if (found) throw new Error('EVIDENCE_NODE_AMBIGUOUS')
      found = entry
    }
    const parent = node.type === 'cornellRow' ? node : row
    for (let index = (node.content?.length ?? 0) - 1; index >= 0; index--) stack.push({ node: node.content![index], row: parent })
  }
  return found
}

function rowText(row: DocNode, zh: boolean): string {
  const cue = row.content?.find((node) => node.type === 'cornellCue'),
    body = row.content?.find((node) => node.type === 'cornellBody')
  return `${zh ? '线索' : 'Cue'}：${cue ? nodeText(cue).trim() || '（空）' : ''}\n${zh ? '笔记' : 'Notes'}：${body ? nodeText(body).trim() : ''}`
}

/** Same outline as selected note context, generated from the captured flat
 * diagram. Iteration avoids recursion overflow and bounds expanded indentation. */
function embedOutline(note: CapturedNoteText, id: string): string {
  const embed = note.embeds[id]
  if (!embed?.kind) return ''
  if (embed.kind === 'mindmap') {
    const parsed = MindmapDataSchema.safeParse(embed.data)
    if (parsed.success && parsed.data.nodes[parsed.data.root]) {
      const { nodes, root } = parsed.data,
        children = new Map<string, string[]>(),
        seen = new Set<string>(),
        lines: string[] = [],
        stack = [{ id: root, depth: 0 }]
      let bytes = 0
      for (const [id, node] of Object.entries(nodes)) {
        if (!node.parent) continue
        const siblings = children.get(node.parent)
        if (siblings) siblings.push(id)
        else children.set(node.parent, [id])
      }
      for (const siblings of children.values()) siblings.sort((a, b) => nodes[a].order - nodes[b].order)
      while (stack.length) {
        const { id, depth } = stack.pop()!,
          node = nodes[id]
        if (!node || seen.has(id)) continue
        seen.add(id)
        if (seen.size > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
        const line = `${'  '.repeat(depth)}- ${node.text}${node.anchor?.type === 'segment' ? ` {segmentId: ${node.anchor.id}}` : ''}`
        bytes += Buffer.byteLength(line) + 1
        if (bytes > NATIVE_SNAPSHOT_MAX_BYTES) throw new NativeSnapshotLimitError()
        lines.push(line)
        const descendants = children.get(id) ?? []
        for (let index = descendants.length - 1; index >= 0; index--) stack.push({ id: descendants[index], depth: depth + 1 })
      }
      return '[mindmap]\n' + lines.join('\n')
    }
  }
  return `[${embed.kind}]\n${embedText(embed.kind, embed.data)}`
}

/** Pure serialization, not a grant. The snapshotter independently replays it
 * through the actual owned reader before issuing any evidence identity. */
export function nativeNoteViewUnit(note: CapturedNoteText, selection: NativeNoteViewSelection): EvidenceTextUnit {
  const found = findNativeNoteNode(note.doc, selection.unitId)
  if (!found) throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
  let text: string
  switch (selection.textView) {
    case 'markdown':
      if (found.node.type === 'embed') throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
      text = nodesToMarkdown([found.node])
      break
    case 'outline':
      if (found.node.type !== 'embed') throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
      text = embedOutline(note, selection.unitId)
      break
    case 'row_en':
    case 'row_zh':
      if (found.node.type !== 'cornellRow') throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
      text = rowText(found.node, selection.textView === 'row_zh')
      break
    default:
      throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
  }
  if (Buffer.byteLength(text) > NATIVE_SNAPSHOT_MAX_BYTES) throw new NativeSnapshotLimitError()
  return {
    identity: { kind: 'native_block', id: selection.unitId },
    textView: selection.textView,
    ordinal: 0,
    text,
    heading: selection.textView,
    nativeRefs: [],
    nativeId: selection.unitId,
    locator: {
      blockId: selection.unitId,
      rowId: found.row?.attrs?.id ?? null,
      view: selection.textView,
      value: `block=${selection.unitId};view=${selection.textView}`
    }
  }
}
