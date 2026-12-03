import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import hostProfile from '../../../../../resources/parsers/docling/host-profile.json'
import recordings from './cst-recordings.json'

const historicalComponent = resolve('.superpowers/sdd/sdd-plan/task-27-runtime/components/docling', hostProfile.inventoryHash)

/** Read exact packets on a checkout without a component. Prefer the real pinned parser when present. */
export function actualCst(bytes: Uint8Array, language: string, sourcePath: string): unknown {
  const sourceHash = createHash('sha256').update(bytes).digest('hex')
  const key = `${language}-${sourceHash}`
  const componentRoot =
    process.env.JIWEI_SYNTAX_COMPONENT_SOURCE ??
    (process.platform === hostProfile.platform &&
    process.arch === hostProfile.arch &&
    existsSync(join(historicalComponent, 'inventory.json')) &&
    existsSync(join(historicalComponent, 'runtime/bin/python3.12'))
      ? historicalComponent
      : undefined)
  if (!componentRoot) {
    const packet = (recordings as Record<string, unknown>)[key]
    if (!packet) throw new Error(`No grammar recording for ${key}`)
    return structuredClone(packet)
  }
  const root = resolve(componentRoot)
  const inventory = readFileSync(join(root, 'inventory.json'))
  if (createHash('sha256').update(inventory).digest('hex') !== hostProfile.inventoryHash) throw new Error('Fixture inventory mismatch')
  const executable = join(root, 'runtime/bin/python3.12'),
    scratch = join(dirname(sourcePath), 'grammar-scratch')
  mkdirSync(scratch, { mode: 0o700 })
  const script = `import sys,json,hashlib,base64
sys.path.append(sys.argv[1])
from importlib.metadata import version
from tree_sitter import Language,Parser
import tree_sitter_python,tree_sitter_javascript,tree_sitter_typescript
request=json.loads(sys.stdin.buffer.read())
original=base64.b64decode(request['source'])
original.decode('utf-8-sig','strict')
bom=3 if original.startswith(b'\\xef\\xbb\\xbf') else 0
data=original[bom:]
language=request['language']
factories={'python':('tree-sitter-python','0.25.0',tree_sitter_python.language),'javascript':('tree-sitter-javascript','0.25.0',tree_sitter_javascript.language),'typescript':('tree-sitter-typescript','0.23.2',tree_sitter_typescript.language_typescript),'tsx':('tree-sitter-typescript','0.23.2',tree_sitter_typescript.language_tsx)}
name,expected,factory=factories[language]
assert version('tree-sitter')=='0.26.0' and version(name)==expected
tree=Parser(Language(factory())).parse(data)
nodes=[]
pending=[(tree.root_node,None,0,None)]
while pending:
 node,parent,order,field=pending.pop()
 index=len(nodes)
 assert index<90000
 nodes.append({'index':index,'parent':parent,'order':order,'field':field,'type':node.type,'named':node.is_named,'missing':node.is_missing,'error':node.is_error,'hasError':node.has_error,'startByte':node.start_byte,'endByte':node.end_byte,'startPoint':list(node.start_point),'endPoint':list(node.end_point),'childCount':node.child_count})
 for i in range(node.child_count-1,-1,-1):pending.append((node.children[i],index,i,node.field_name_for_child(i)))
print(json.dumps({'format':'tree-sitter-native-v1','sourceHash':hashlib.sha256(original).hexdigest(),'sourceBytes':len(original),'parserBytes':len(data),'bomBytes':bom,'language':language,'grammar':{'name':name,'version':expected,'coreVersion':'0.26.0'},'hasError':tree.root_node.has_error,'nodes':nodes},separators=(',',':')))
`
  const output = execFileSync(
    '/usr/bin/sandbox-exec',
    [
      '-D',
      `EXECUTABLE=${executable}`,
      '-D',
      `BUNDLE=${root}`,
      '-D',
      `INPUT=${dirname(sourcePath)}`,
      '-D',
      `SCRATCH=${scratch}`,
      '-f',
      resolve('resources/parsers/docling/controlled-worker.sb'),
      executable,
      '-I',
      '-S',
      '-B',
      '-c',
      script,
      join(root, 'runtime/lib/python3.12/site-packages')
    ],
    {
      input: JSON.stringify({ source: Buffer.from(bytes).toString('base64'), language }),
      timeout: 15000,
      maxBuffer: 40 * 1024 * 1024,
      env: { PATH: '/usr/bin:/bin' }
    }
  )
  const capture = process.env.JIWEI_CAPTURE_CST_PACKETS
  if (capture) writeFileSync(join(capture, `${key}.json`), output)
  return JSON.parse(output.toString('utf8'))
}
