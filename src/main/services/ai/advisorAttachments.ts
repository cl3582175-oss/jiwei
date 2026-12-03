import { attachmentStatus } from '../attachments'
import { canReadSource } from '../attachmentsAccess'
import { canUseNote } from '../notePrivacy'
import { recognizeRegion } from '../recognize'
import { asExternalData } from '../agent/wrap'
import type { MemoSource } from '@shared/advisor'
import type { RequestReadSession } from './requestReadSession'
import { contextView, selectedContextHit } from './selectedContext'
import { attachmentPreview } from './attachmentPreview'
import { selectedSourceImage } from './selectedImage'

export async function advisorAttachmentInput(ids: string[], decisionId: string, vision: boolean, zh: boolean, reader: RequestReadSession) {
  const blocks: string[] = [],
    images: { data: Uint8Array; mediaType: string }[] = [],
    refs: MemoSource[] = []
  for (const id of ids) {
    reader.assertCurrent()
    const note = id.startsWith('note:'),
      rootId = id.replace(/^note:/, '')
    if (note ? !canUseNote(rootId, decisionId, reader.connection) : !canReadSource(id, decisionId, reader.connection))
      throw new Error('Attachment access revoked')
    const a = attachmentStatus([id], decisionId)[0]
    if (!a || a.deleted || a.error) throw new Error('Attachment unavailable')
    const view = contextView(reader, note ? 'note' : 'source', rootId)
    if (!view) {
      blocks.push(asExternalData('attachment:' + a.name, zh ? '所选版本尚不可读。' : 'Selected version not ready.'))
      continue
    }
    const preview = note
      ? { hits: view.units.filter((unit) => unit.text?.trim()).map((unit) => selectedContextHit(reader, view, unit)), notice: '' }
      : attachmentPreview(reader, view)
    let remaining = 12000
    const parts: string[] = []
    for (const hit of preview.hits) {
      if (remaining <= 0) break
      const unit = view.units.find((unit) => unit.identity.id === hit.evidence!.unitId)!
      const selected = selectedContextHit(reader, view, unit, Math.min(remaining, hit.text.length))
      parts.push(selected.text)
      refs.push({
        id: '',
        parentType: note ? 'note' : 'source',
        parentId: rootId,
        ownerId: selected.ownerId,
        title: view.title,
        text: selected.text.slice(0, 700),
        locator: selected.locator
      })
      remaining -= selected.text.length + 2
    }
    const text = parts.join('\n\n')
    if (a.kind === 'image' && !note) {
      const image = await selectedSourceImage(reader, id)
      if (image) {
        if (vision && images.length < 4) images.push(image)
        else if (!text) {
          const recognized = await recognizeRegion(`data:${image.mediaType};base64,${image.data.toString('base64')}`)
          reader.assertCurrent()
          blocks.push(asExternalData('attachment:' + a.name, recognized ?? ''))
        }
      } else blocks.push(asExternalData('attachment:' + a.name, zh ? '所选原图不可用。' : 'Selected original image unavailable.'))
    }
    blocks.push(
      asExternalData(
        'attachment:' + a.name,
        [
          text,
          preview.notice,
          preview.hits.reduce((sum, hit) => sum + hit.text.length + 2, 0) > 12002
            ? zh
              ? '（仅提供预算内的前文）'
              : '(Opening text within the context budget only)'
            : '',
          !text ? `${zh ? '所选文字不可用；附件状态' : 'Selected text unavailable; attachment status'}: ${a.status}` : ''
        ]
          .filter(Boolean)
          .join('\n'),
        { maxChars: 20000, overflow: 'reject' }
      )
    )
  }
  reader.assertCurrent()
  return { blocks, images, refs }
}
