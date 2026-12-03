import type { ComponentPropsWithRef } from 'react'
/** Native playback only. ASR, editing, assist and workspace focus belong to the caller. */
export function MediaReadingSurface({ video, ...props }: ComponentPropsWithRef<'video'> & { video: boolean }) {
  return video ? <video {...props} /> : <audio {...props} />
}
