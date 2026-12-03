import { z } from 'zod'
import {
  createNativeArtifact,
  nativeHash,
  readNativeArtifact,
  NativeIRContextSchema,
  type NativeNode,
  type NativeIRContext
} from './nativeDocument'
import { nativeText } from './nativeText'
import { createMediaArtifact, buildMediaUnits, type MediaObservationSchema } from './mediaUnits'
import { NativeSemanticStructureSchema } from './nativeSemantic'

type SubtitleFormat = 'srt' | 'vtt'
interface SubtitleBlock {
  key: string
  kind: 'cue' | 'metadata' | 'unparsed'
  raw: string
  identifier: string | null
  timing: string | null
  settings: string | null
  text: string | null
  startMs: number | null
  endMs: number | null
  voiceLabels: string[]
  range: Record<string, unknown>
  issues: string[]
  cueIndex?: number
}

function originalText(bytes: Uint8Array) {
  if (bytes.length > 8 * 1024 * 1024) throw new Error('NATIVE_SUBTITLE_RESOURCE_LIMIT')
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null
  if (!encoding) {
    const parsed = nativeText(bytes)
    return {
      ...parsed,
      encoding: parsed.metadata.encoding,
      metadata: Object.fromEntries(Object.entries(parsed.metadata).filter(([key]) => key !== 'sourceBytes'))
    }
  }
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes),
    cps = [0]
  let cp = 0
  for (const char of text) {
    if (char.length === 2) cps.push(cp)
    cps.push(++cp)
  }
  return {
    text,
    encoding,
    metadata: {
      encoding,
      encodingBasis: 'UTF16_BOM',
      bomBytes: 2,
      byteMapping: 'ORIGINAL_BYTES_ROUNDTRIP_VERIFIED',
      newlineNormalization: 'none'
    },
    range: (start: number, end: number) => ({
      utf16Start: start,
      utf16End: end,
      codepointStart: cps[start],
      codepointEnd: cps[end],
      byteStart: 2 + start * 2,
      byteEnd: 2 + end * 2,
      bytePrecision: 'exact'
    })
  }
}
function timestamp(value: string): number | null {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(value)
  if (!match || Number(match[2]) > 59 || Number(match[3]) > 59) return null
  const ms = Number(match[1] ?? 0) * 3600000 + Number(match[2]) * 60000 + Number(match[3]) * 1000 + Number(match[4].padEnd(3, '0'))
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
}

/** Dedicated original-subtitle adapter. Never uses the legacy normalization,
 * repeated-cue merge or 45-second paragraph projection as a source boundary. */
export function createSubtitleArtifact(source: Uint8Array, extension: SubtitleFormat) {
  z.enum(['srt', 'vtt']).parse(extension)
  const blocks: SubtitleBlock[] = [],
    issues: string[] = []
  let decoded: ReturnType<typeof originalText> | undefined
  try {
    decoded = originalText(source)
  } catch (error) {
    if (source.length > 8 * 1024 * 1024) throw error
    issues.push('SUBTITLE_ENCODING_UNAVAILABLE')
  }
  const text = decoded?.text ?? null
  if (text !== null) {
    if (extension === 'vtt' && !/^WEBVTT(?:[ \t\r\n]|$)/.test(text)) issues.push('WEBVTT_HEADER_UNVERIFIED')
    const lines = [...text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)]
      .filter((match) => match[0].length)
      .map((match) => ({
        text: match[0].replace(/(?:\r\n|\r|\n)$/, ''),
        start: match.index,
        end: match.index + match[0].length,
        contentEnd: match.index + match[0].replace(/(?:\r\n|\r|\n)$/, '').length
      }))
    let group: typeof lines = [],
      cueIndex = 0
    const flush = () => {
      if (!group.length) return
      if (blocks.length >= 90000) throw new Error('NATIVE_SUBTITLE_RESOURCE_LIMIT')
      const start = group[0].start,
        end = group.at(-1)!.contentEnd,
        raw = text.slice(start, end),
        metadata = extension === 'vtt' && /^(?:WEBVTT|NOTE|STYLE|REGION)(?:[ \t\r\n]|$)/.test(raw),
        timingIndex = metadata ? -1 : group.findIndex((line) => line.text.includes('-->')),
        block: SubtitleBlock = {
          key: 'subtitle:' + blocks.length,
          kind: metadata ? 'metadata' : timingIndex >= 0 ? 'cue' : 'unparsed',
          raw,
          identifier: null,
          timing: null,
          settings: null,
          text: null,
          startMs: null,
          endMs: null,
          voiceLabels: [],
          range: decoded!.range(start, end),
          issues: []
        }
      if (metadata && /X-TIMESTAMP-MAP/.test(raw)) block.issues.push('SUBTITLE_EXTERNAL_TIME_MAP_UNAPPLIED')
      if (block.kind === 'unparsed') block.issues.push('SUBTITLE_UNPARSED_BLOCK')
      if (timingIndex >= 0) {
        block.cueIndex = cueIndex++
        block.identifier = timingIndex ? text.slice(start, group[timingIndex - 1].contentEnd) : null
        block.timing = group[timingIndex].text
        block.text = text.slice(Math.min(group[timingIndex].end, end), end)
        const timing = /^\s*(\S+)\s+-->\s+(\S+)(?:[ \t]+(.*))?$/.exec(block.timing)
        if (timing) {
          block.startMs = timestamp(timing[1])
          block.endMs = timestamp(timing[2])
          block.settings = timing[3] ?? null
        }
        if (block.startMs === null || block.endMs === null || block.endMs < block.startMs) {
          block.startMs = block.endMs = null
          block.issues.push('SUBTITLE_TIMING_UNVERIFIED')
        }
        if (timingIndex > 1) block.issues.push('SUBTITLE_MULTILINE_IDENTIFIER')
        if (!block.text) block.issues.push('SUBTITLE_CUE_TEXT_EMPTY')
        block.voiceLabels = [...new Set([...block.text.matchAll(/<v(?:\.[^\s.>]+)*[ \t]+([^<>\r\n]+)>/g)].map((match) => match[1].trim()))]
        if (block.voiceLabels.length > 1) block.issues.push('MULTIPLE_SOURCE_SPEAKER_LABELS')
        if (block.voiceLabels.some((label) => label.length > 64)) block.issues.push('SOURCE_SPEAKER_LABEL_UNMAPPABLE')
      }
      blocks.push(block)
      group = []
    }
    for (const line of lines) {
      if (/^[ \t]*$/.test(line.text)) flush()
      else group.push(line)
    }
    flush()
  }
  const cues = blocks.filter((block) => block.kind === 'cue'),
    identifiers = new Map<string, number>()
  for (const cue of cues) if (cue.identifier !== null) identifiers.set(cue.identifier, (identifiers.get(cue.identifier) ?? 0) + 1)
  for (const cue of cues) if (cue.identifier !== null && identifiers.get(cue.identifier)! > 1) cue.issues.push('SUBTITLE_CUE_ID_AMBIGUOUS')
  if (!cues.length) issues.push('SUBTITLE_NO_CUES')
  const observation: z.infer<typeof MediaObservationSchema> = {
    origin: 'subtitles',
    engine: { name: 'jiwei-original-subtitles', version: 'original-v1' },
    capabilities: { audio: 'unavailable', transcript: cues.length ? 'available' : 'unavailable', frames: 'unavailable' },
    cues: cues.map((cue) => ({
      key: cue.key,
      text: cue.text!,
      startMs: cue.startMs,
      endMs: cue.endMs,
      timePrecision: cue.startMs === null ? 'unknown' : 'segment',
      ...(cue.voiceLabels.length === 1 && cue.voiceLabels[0].length <= 64
        ? { speaker: { ref: cue.voiceLabels[0], basis: 'source' as const } }
        : {})
    }))
  }
  const base = readNativeArtifact(createMediaArtifact(source, observation)),
    structure = NativeSemanticStructureSchema.parse((base.raw as { structure: unknown }).structure),
    nodes: NativeNode[] = base.nodes.filter((node) => node.key === 'media' || node.key.startsWith('ability:')),
    semantics = new Map(structure.units.map((unit) => [unit.key, unit])),
    cueNodes = new Map<number, NativeNode[]>()
  for (const node of base.nodes) {
    const key = /^cue:(\d+)(?::|$)/.exec(node.key)
    if (key) {
      const group = cueNodes.get(Number(key[1])) ?? []
      group.push(node)
      cueNodes.set(Number(key[1]), group)
    }
  }
  nodes[0].issues.push(...issues)
  for (const block of blocks) {
    if (block.kind === 'cue') {
      const prefix = 'cue:' + block.cueIndex
      for (const node of cueNodes.get(block.cueIndex!) ?? []) {
        if (node.key === prefix) node.issues.push(...block.issues)
        nodes.push(node)
      }
    } else {
      const key = block.key
      nodes.push({
        key,
        parent: 'media',
        kind: 'native',
        text: block.raw,
        view: 'original',
        location: {
          kind: 'native',
          recordId: key,
          precision: 'unit',
          validationStatus: block.kind === 'metadata' ? 'verified' : 'unverified'
        },
        issues: block.issues
      })
      semantics.set(key, { key, kind: 'native_block' })
    }
  }
  if (!decoded) {
    nodes.push({
      key: 'subtitle:unparsed-original',
      parent: 'media',
      kind: 'native',
      text: null,
      view: 'original',
      location: { kind: 'source', precision: 'unknown', validationStatus: 'unverified' },
      issues: ['SUBTITLE_ENCODING_UNAVAILABLE'],
      unavailable: true
    })
    semantics.set('subtitle:unparsed-original', { key: 'subtitle:unparsed-original', kind: 'native_block' })
  }
  if (nodes.length > 100000) throw new Error('NATIVE_SUBTITLE_RESOURCE_LIMIT')
  return createNativeArtifact('media', source, base.engine, nodes, {
    ...(base.raw as object),
    structure: { ...structure, units: nodes.map((node) => semantics.get(node.key)!) },
    originalSubtitle: {
      format: extension,
      sourceBytes: source,
      text,
      encoding: decoded?.encoding ?? 'unavailable',
      encodingMetadata: decoded?.metadata ?? null,
      blocks,
      issues,
      speakerLabelBasis: 'SOURCE_CUE_MARKUP_ONLY_NOT_IDENTITY'
    }
  })
}

export function parseSubtitleInput(input: unknown) {
  const request = z
    .strictObject({ source: z.instanceof(Uint8Array), extension: z.enum(['srt', 'vtt']), sourceIRContext: NativeIRContextSchema })
    .parse(input)
  if (request.sourceIRContext.rootRef.entityType !== 'source') throw new Error('NATIVE_MEDIA_SOURCE_REQUIRED')
  if (nativeHash(request.source) !== request.sourceIRContext.snapshotHash) throw new Error('NATIVE_SOURCE_HASH_MISMATCH')
  const artifact = createSubtitleArtifact(request.source, request.extension)
  return { nativeArtifact: artifact, ...buildMediaUnits(artifact, request.sourceIRContext as NativeIRContext) }
}
