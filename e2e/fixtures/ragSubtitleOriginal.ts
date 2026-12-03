/** Independent original-subtitle reader. No parser artifact, SourceIR, retrieved
 * text, ASR output or external time mapping supplies any cue body here. */
export function readIndependentSubtitleOriginal(text: string, format: 'srt' | 'vtt') {
  type Line = { text: string; end: number; contentEnd: number }
  const blocks: Line[][] = [],
    lines = text.split(/(\r\n|\r|\n)/)
  let group: Line[] = [],
    offset = 0
  const flush = () => {
    if (group.length) blocks.push(group)
    group = []
  }
  for (let index = 0; index < lines.length; index += 2) {
    const content = lines[index],
      ending = lines[index + 1] ?? '',
      line = { text: content, contentEnd: offset + content.length, end: offset + content.length + ending.length }
    if (/^[ \t]*$/.test(content)) flush()
    else group.push(line)
    offset = line.end
  }
  flush()
  if (!blocks.length || blocks.length > 90_000) return null
  if (format === 'vtt' && !/^WEBVTT(?:[ \t].*)?$/.test(blocks[0][0].text)) return null
  const timestamp = (value: string): number | null => {
      const match =
        format === 'srt' ? /^(\d{2,}):(\d{2}):(\d{2}),(\d{3})$/.exec(value) : /^(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})$/.exec(value)
      if (!match || Number(match[2]) > 59 || Number(match[3]) > 59) return null
      const valueMs = Number(match[1] ?? 0) * 3_600_000 + Number(match[2]) * 60_000 + Number(match[3]) * 1000 + Number(match[4])
      return Number.isSafeInteger(valueMs) ? valueMs : null
    },
    identifiers = new Set<string>(),
    cues = new Map<string, { text: string; startMs: number; endMs: number; speakerRef?: string }>()
  for (const [index, block] of blocks.entries()) {
    if (format === 'vtt') {
      if (block.some((line) => /X-TIMESTAMP-MAP/.test(line.text))) return null
      if (index === 0) continue
      if (/^(?:NOTE|STYLE|REGION)(?:[ \t]|$)/.test(block[0].text)) continue
      if (/^WEBVTT(?:[ \t]|$)/.test(block[0].text)) return null
    }
    const timingIndex = format === 'srt' ? 1 : block[0].text.includes('-->') ? 0 : 1,
      identifier = timingIndex ? block[0].text : null
    if (
      block.length <= timingIndex + 1 ||
      (format === 'srt' && !/^\d+$/.test(identifier ?? '')) ||
      (identifier !== null && identifiers.has(identifier))
    )
      return null
    if (identifier !== null) identifiers.add(identifier)
    const timing = /^[ \t]*(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(block[timingIndex].text)
    if (!timing || (format === 'srt' && timing[3]?.trim())) return null
    const startMs = timestamp(timing[1]),
      endMs = timestamp(timing[2]),
      body = text.slice(block[timingIndex].end, block.at(-1)!.contentEnd)
    if (startMs === null || endMs === null || endMs <= startMs || !body) return null
    const labels = [...new Set([...body.matchAll(/<v(?:\.[^\s.>]+)*[ \t]+([^<>\r\n]+)>/g)].map((match) => match[1].trim()))],
      speakerRef = labels.length === 1 && labels[0].length <= 64 ? labels[0] : undefined
    // The public producer keys blocks, including VTT header/metadata blocks;
    // the displayed SRT/VTT identifier is a separate original field.
    cues.set('subtitle:' + index, { text: body, startMs, endMs, ...(speakerRef ? { speakerRef } : {}) })
  }
  return cues.size ? cues : null
}
