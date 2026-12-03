import * as Y from 'yjs'
import { yDocToProsemirrorJSON } from '@tiptap/y-tiptap'
import { DOC_FIELD, EMBEDS_FIELD, type DocJSON } from '@shared/types'
import type { EmbedsData } from './derive'

/** The existing native Yjs decoder, shared by main captures and pure worker adapters. */
export function decodeNoteState(state: Uint8Array): { doc: DocJSON; embeds: EmbedsData } {
  const ydoc = new Y.Doc()
  try {
    Y.applyUpdate(ydoc, state)
    return { doc: yDocToProsemirrorJSON(ydoc, DOC_FIELD) as DocJSON, embeds: ydoc.getMap(EMBEDS_FIELD).toJSON() as EmbedsData }
  } finally {
    ydoc.destroy()
  }
}
