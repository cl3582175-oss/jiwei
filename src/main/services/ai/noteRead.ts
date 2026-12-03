import type { DocNode } from '@shared/types'
import { nodeText } from '../../lib/derive'
import { imageAssetId, imagesIn } from '../../lib/noteImageText'
import { sliceEvidenceText, type EvidenceTextUnit, type EvidenceTextView } from './evidenceReader'
import { nativeNoteViewUnit } from './nativeNoteViews'

interface TextSpan {
  start: number
  end: number
  unit: EvidenceTextUnit
}
interface NoteLayout {
  text: string
  spans: TextSpan[]
}
/** Display labels remain navigation metadata. Only exact captured text ranges
 * acquire evidence identities; offsets refer to this unnumbered layout. */
function noteLayout(view: EvidenceTextView, zh: boolean, vision: boolean): NoteLayout {
  const layout: NoteLayout = { text: '', spans: [] }
  const blocks = new Map<string, EvidenceTextUnit[]>(),
    images = new Map<string, EvidenceTextUnit>()
  for (const unit of view.units) {
    if (typeof unit.locator.imageId === 'string') images.set(unit.locator.imageId, unit)
    else if (unit.nativeId) blocks.set(unit.nativeId, [...(blocks.get(unit.nativeId) ?? []), unit])
  }
  const imageUnit = (node: DocNode) => {
    const id = node.attrs?.id,
      unit = typeof id === 'string' ? images.get(id) : undefined
    return unit?.locator.assetId === imageAssetId(node) ? unit : undefined
  }
  const append = (text: string) => {
    layout.text += text
  }
  const evidence = (unit: EvidenceTextUnit, end = unit.text?.length ?? 0) => {
    if (!unit.text || !end) return
    const start = layout.text.length
    append(unit.text.slice(0, end))
    layout.spans.push({ start, end: layout.text.length, unit })
  }
  const unitFor = (id: unknown, text: string): EvidenceTextUnit => {
    const matches = typeof id === 'string' ? (blocks.get(id) ?? []).filter((unit) => unit.text === text) : []
    if (matches.length !== 1) throw new Error('EVIDENCE_VERSION_MISMATCH')
    return matches[0]
  }
  if (!view.nativeNote) {
    for (const unit of view.units) {
      if (layout.text) append('\n')
      append(`[${unit.nativeId ?? unit.identity.id}] `)
      if (unit.text === null) append(zh ? '（此单元没有可读文本）' : '(no readable text for this unit)')
      else evidence(unit)
    }
    return layout
  }
  const { doc, embeds } = view.nativeNote
  const block = (node: DocNode, label: string) => {
    append(`\n  ${label}[${node.attrs?.id ?? '?'}] `)
    if (node.type === 'embed') {
      const id = node.attrs?.id,
        unit = typeof id === 'string' && id ? nativeNoteViewUnit(view.nativeNote!, { textView: 'outline', unitId: id }) : null
      if (unit?.text) evidence(unit)
      else
        append(`[${String(embeds[String(id)]?.kind ?? 'embed')}] ` + (zh ? '（没有可读的已捕获内容）' : '(no readable captured content)'))
      return
    }
    const text = nodeText(node).trim(),
      images = imagesIn(node),
      continuations: { imageId: unknown; recognizedTextCharacters: number; readTool: string; charOffset: number }[] = []
    if (text) evidence(unitFor(node.attrs?.id, text))
    images.forEach((image, index) => {
      if (text || index) append('\n')
      append(`${zh ? '[图片' : '[Image'} ${image.attrs?.id ?? '?'}] ${image.attrs?.alt ?? ''}\n`)
      const unit = imageUnit(image)
      if (!unit?.text) append(zh ? '（图片尚未识别文字）' : '(Image text has not been recognized yet)')
      else {
        const preview = sliceEvidenceText(unit.text, 0, 1500)
        evidence(unit, preview.end)
        if (preview.next !== null)
          continuations.push({
            imageId: image.attrs?.id,
            recognizedTextCharacters: unit.text.length,
            readTool: 'note_read',
            charOffset: preview.next
          })
      }
    })
    if (!text && !images.length) append(zh ? '（空）' : '(empty)')
    for (const continuation of continuations) append('\n' + JSON.stringify(continuation))
  }
  let row = 0
  for (const top of doc.content ?? []) {
    if (top.type === 'cornellRow') {
      if (layout.text) append('\n')
      append(`${zh ? '行' : 'Row'} ${++row}（ID：${top.attrs?.id}）`)
      const cue = top.content?.find((node) => node.type === 'cornellCue'),
        body = top.content?.find((node) => node.type === 'cornellBody')
      for (const child of cue?.content ?? []) block(child, zh ? '线索' : 'cue')
      for (const child of body?.content ?? []) block(child, zh ? '笔记' : 'note')
      if (!vision && body && !nodeText(body).trim() && imagesIn(body).some((image) => !imageUnit(image)))
        append(
          '\n' +
            (zh
              ? `第 ${row} 行是图片，暂时读不出内容：可以在设置里开启图片识别，或换用能看图的模型。请在回复中告诉用户，不得编造这张图片的题目。`
              : `Row ${row} contains an image whose content cannot be read yet. Tell the user to enable image recognition in Settings or switch to a vision model. Do not invent questions about the image.`)
        )
    } else if (top.type === 'cornellSummary') {
      if (layout.text) append('\n')
      append(zh ? '总结' : 'Summary')
      for (const child of top.content ?? []) block(child, '')
    }
  }
  return layout
}

export function describeNote(view: EvidenceTextView, zh: boolean, vision = false): string {
  return noteLayout(view, zh, vision).text
}

export function noteReadPage(
  view: EvidenceTextView,
  input: { imageId?: string; blockId?: string; charOffset: number; charLimit: number },
  zh: boolean,
  vision = false
) {
  let layout: NoteLayout
  if (input.blockId) {
    const units = view.units.filter((unit) => unit.nativeId === input.blockId)
    if (units.length !== 1 || units[0].text === null) throw new Error('SELECTED_NOTE_BLOCK_UNAVAILABLE')
    const unit = units[0]
    layout = { text: unit.text!, spans: [{ start: 0, end: unit.text!.length, unit }] }
  } else if (input.imageId) {
    if (!view.nativeNote) throw new Error('SELECTED_IMAGE_REPRESENTATION_UNAVAILABLE')
    const unit = view.units.find((item) => item.locator.imageId === input.imageId)
    if (!unit?.text) throw new Error('SELECTED_IMAGE_TEXT_UNAVAILABLE')
    layout = { text: unit.text, spans: [{ start: 0, end: unit.text.length, unit }] }
  } else layout = noteLayout(view, zh, vision)
  const page = sliceEvidenceText(layout.text, input.charOffset, input.charLimit),
    fragments: { text: string; evidence?: { unit: EvidenceTextUnit; start: number; end: number } }[] = []
  let cursor = input.charOffset
  for (const span of layout.spans) {
    const start = Math.max(input.charOffset, span.start),
      end = Math.min(page.end, span.end)
    if (end <= start) continue
    if (start > cursor) fragments.push({ text: layout.text.slice(cursor, start) })
    fragments.push({
      text: layout.text.slice(start, end),
      evidence: { unit: span.unit, start: start - span.start, end: end - span.start }
    })
    cursor = end
  }
  if (cursor < page.end) fragments.push({ text: layout.text.slice(cursor, page.end) })
  return { fragments, totalCharacters: layout.text.length, next: page.next }
}
