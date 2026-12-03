/** Fixed document subprocess. No DB, arbitrary modules/paths, credentials or public dispatch. */
import { readFile, writeFile, open, lstat } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { connect } from 'node:net'
import { parseHtml, parseEpub } from './documentFormats'
import { parseDoc } from './doc'
import { parseDocx } from './docx'
import { parsePptx } from '../main/services/parsers/pptx'
import { documentTextArtifact } from '../main/services/parsers/documentText'
import { nativeHash, readNativeArtifact, createNativeArtifact, type NativeDocumentArtifact } from '../main/services/parsers/nativeDocument'
import { parseCode } from '../main/services/parsers/code'
import { buildCodeResults } from '../main/services/parsers/codeUnits'
import { CodeSyntaxSchema } from '../main/services/parsers/codeSyntax'
import { createDoclingArtifact } from '../main/services/parsers/sourceIR'
import { combineOfficeDocumentArtifacts, buildDocumentResults } from '../main/services/parsers/documentPipeline'
import { encodeDocumentBody } from '../main/services/parsers/documentBodyWire'
import {
  DOCUMENT_PROTOCOL,
  DOCUMENT_BODY_SCHEMA,
  DocumentRequestSchema,
  DocumentTerminalSchema
} from '../main/services/parsers/documentProtocol'
const emit = (data: unknown) => process.stdout.write(JSON.stringify(data) + '\n')
console.log = () => {
  process.stderr.write('DOCUMENT_LIBRARY_OUTPUT\n')
}
let stage = 'BOOTSTRAP'
async function main() {
  if (process.argv.length !== 2 || process.versions.electron !== '44.7.0') throw new Error('RUNTIME_MISMATCH')
  let line = ''
  for await (const bytes of process.stdin) {
    line += bytes.toString('utf8')
    if (Buffer.byteLength(line) > 65536) throw new Error('PROTOCOL_INVALID')
  }
  const request = DocumentRequestSchema.parse(JSON.parse(line)),
    office = ['docx', 'pptx'].includes(request.format)
  if (process.ppid !== request.parentPid) throw new Error('PARENT_MISMATCH')
  if (
    request.operation === 'docling' ||
    request.operation === 'syntax' ||
    (request.operation === 'native-evidence' && !office) ||
    (request.operation === 'native-semantic' && ['pdf', 'image', 'docx', 'pptx'].includes(request.format)) ||
    (request.operation === 'docling-semantic' && !['pdf', 'image', 'docx', 'pptx'].includes(request.format))
  )
    throw new Error('PROTOCOL_INVALID')
  if (
    request.operation === 'docling-semantic'
      ? !request.inputs.upstream || Boolean(request.inputs.nativeArtifact) !== office
      : request.operation !== 'code-semantic' && Object.keys(request.inputs).length > 0
  )
    throw new Error('PROTOCOL_INVALID')
  const watcher = setInterval(() => {
    if (process.ppid !== request.parentPid) process.exit(72)
  }, 250)
  watcher.unref()
  const bundle = resolve(dirname(process.argv[1]), '..'),
    input = resolve(process.cwd(), '../input'),
    source = join(input, 'source')
  if (
    !process.execPath.startsWith(join(bundle, 'runtime') + '/') ||
    nativeHash(await readFile(join(bundle, 'inventory.json'))) !== request.inventoryHash
  )
    throw new Error('RUNTIME_MISMATCH')
  const bytes = await readFile(source)
  if (bytes.length !== request.sourceBytes || nativeHash(bytes) !== request.sourceHash) throw new Error('SOURCE_HASH_MISMATCH')
  const denials: string[] = []
  for (const [name, path, flags] of [
    ['input_write', source, 'a'],
    ['runtime_write', process.execPath, 'a'],
    ['dependency_write', process.argv[1], 'a'],
    ['ungranted_read', resolve(input, '../deny-canary'), 'r']
  ]) {
    try {
      const file = await open(path, flags)
      await file.close()
      throw new Error('ISOLATION_FAILED')
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      denials.push(name)
    }
  }
  for (const [name, host, port] of [
    ['outbound', '1.1.1.1', 443],
    ['loopback', '127.0.0.1', 9]
  ] as const) {
    await new Promise<void>((ok, no) => {
      const socket = connect({ host, port })
      socket.setTimeout(200, () => {
        socket.destroy()
        no(new Error('ISOLATION_FAILED'))
      })
      socket.once('connect', () => {
        socket.destroy()
        no(new Error('ISOLATION_FAILED'))
      })
      socket.once('error', (error: NodeJS.ErrnoException) => {
        socket.destroy()
        if (['EPERM', 'EACCES'].includes(error.code ?? '')) {
          denials.push(name)
          ok()
        } else no(new Error('ISOLATION_FAILED'))
      })
    })
  }
  emit({
    type: 'hello',
    protocol: DOCUMENT_PROTOCOL,
    requestId: request.requestId,
    profileHash: request.profileHash,
    inventoryHash: request.inventoryHash,
    operation: request.operation,
    runtime: 'electron-44.7.0',
    denials
  })
  stage = 'CONVERT'
  emit({ type: 'progress', requestId: request.requestId, stage: 'parse' })
  let artifact: NativeDocumentArtifact
  const readInput = async (name: 'upstream' | 'nativeArtifact') => {
    const descriptor = request.inputs[name]!,
      path = join(input, name === 'upstream' ? 'upstream.json' : 'office-native.json'),
      stat = await lstat(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== descriptor.bytes) throw new Error('SOURCE_HASH_MISMATCH')
    const data = await readFile(path)
    if (nativeHash(data) !== descriptor.sha256) throw new Error('SOURCE_HASH_MISMATCH')
    return data
  }
  if (request.operation === 'code-semantic') {
    const extension = request.sourceExtension
    if (!extension) throw new Error('PROTOCOL_INVALID')
    const parsed = await parseCode(source, extension, { nativeArtifact: true })
    artifact = parsed.nativeArtifact
    if (artifact.format !== request.format) throw new Error('PROTOCOL_INVALID')
    const original = readNativeArtifact(artifact),
      raw = original.raw as Record<string, unknown>
    if (request.inputs.upstream) {
      const syntax = CodeSyntaxSchema.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await readInput('upstream'))))
      artifact = createNativeArtifact('code', bytes, original.engine, original.nodes, { ...raw, syntax })
    } else if (request.syntaxUnavailableReason) {
      if (request.syntaxUnavailableReason === 'EMPTY_INPUT' ? bytes.length !== 0 : raw.byteMapping === 'ORIGINAL_BYTES_ROUNDTRIP_VERIFIED')
        throw new Error('PROTOCOL_INVALID')
    }
  } else if (request.operation === 'docling-semantic') {
    const raw = await readInput('upstream'),
      parsed = createDoclingArtifact(request.format, bytes, raw)
    if (office) {
      const originalBytes = await readInput('nativeArtifact'),
        original: NativeDocumentArtifact = {
          version: 'native-document-v3',
          format: request.format,
          sourceHash: request.sourceHash,
          bytes: originalBytes,
          hash: request.inputs.nativeArtifact!.sha256
        }
      artifact = combineOfficeDocumentArtifacts(bytes, original, parsed)
    } else artifact = parsed
  } else {
    const options = { nativeArtifact: true, documentStructure: true } as const
    const result =
      request.format === 'md'
        ? { nativeArtifact: documentTextArtifact(bytes, 'md') }
        : request.format === 'html'
          ? await parseHtml(source, options)
          : request.format === 'epub'
            ? await parseEpub(source, () => {}, options)
            : request.format === 'doc'
              ? await parseDoc(source, options)
              : request.format === 'docx'
                ? await parseDocx(source, options)
                : await parsePptx(source, options)
    artifact = result.nativeArtifact
  }
  stage = 'SERIALIZE'
  readNativeArtifact(artifact)
  if (artifact.sourceHash !== request.sourceHash || artifact.bytes.length > 64 * 1024 * 1024) throw new Error('ARTIFACT_LIMIT')
  const outputs: [string, Uint8Array][] = [['artifact.json', artifact.bytes]]
  let bodies: ReturnType<typeof DocumentTerminalSchema.parse>['bodies']
  if (request.operation !== 'native-evidence') {
    const result = (request.operation === 'code-semantic' ? buildCodeResults : buildDocumentResults)(artifact, request.binding),
      sourceIR = encodeDocumentBody(Buffer.from(JSON.stringify(result.sourceIR))),
      semanticUnits = encodeDocumentBody(Buffer.from(JSON.stringify(result.semanticUnits)))
    bodies = {
      schema: DOCUMENT_BODY_SCHEMA,
      sourceIR: sourceIR.descriptor,
      semanticUnits: semanticUnits.descriptor,
      nodes: result.sourceIR.data?.nodes.length ?? 0,
      units: result.semanticUnits.data?.length ?? 0
    }
    outputs.push(['source-ir.json', sourceIR.bytes], ['semantic-units.json', semanticUnits.bytes])
  }
  if (outputs.reduce((sum, [, data]) => sum + data.length, 0) > request.budget.scratchBytes) throw new Error('SCRATCH_LIMIT')
  for (const [name, data] of outputs) await writeFile(join(process.cwd(), name), data, { flag: 'wx', mode: 0o600 })
  const usage = process.cpuUsage(),
    cpuSeconds = (usage.user + usage.system) / 1e6
  if (cpuSeconds > request.budget.cpuSeconds) throw new Error('CPU_LIMIT')
  emit(
    DocumentTerminalSchema.parse({
      type: 'result',
      protocol: DOCUMENT_PROTOCOL,
      requestId: request.requestId,
      sourceHash: request.sourceHash,
      profileHash: request.profileHash,
      inventoryHash: request.inventoryHash,
      operation: request.operation,
      binding: request.binding,
      artifactHash: artifact.hash,
      artifactBytes: artifact.bytes.length,
      conversionStatus: 'success',
      maxRSSBytes: process.resourceUsage().maxRSS * 1024,
      cpuSeconds,
      ...(bodies ? { bodies } : {})
    })
  )
}
void main().catch((error) => {
  const known = new Set([
    'PROTOCOL_INVALID',
    'PARENT_MISMATCH',
    'RUNTIME_MISMATCH',
    'SOURCE_HASH_MISMATCH',
    'ISOLATION_FAILED',
    'ARTIFACT_LIMIT',
    'CPU_LIMIT',
    'SCRATCH_LIMIT'
  ])
  emit({
    type: 'error',
    protocol: DOCUMENT_PROTOCOL,
    code:
      error instanceof Error && error.message === 'DOCUMENT_BODY_LIMIT'
        ? 'ARTIFACT_LIMIT'
        : error instanceof Error && known.has(error.message)
          ? error.message
          : 'DOCUMENT_WORKER_FAILED',
    stage,
    errorType: error instanceof TypeError ? 'TypeError' : 'OtherError'
  })
  process.exitCode = 1
})
