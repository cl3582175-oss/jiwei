import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const root = process.cwd()
const options = ts.readConfigFile(join(root, 'tsconfig.node.json'), ts.sys.readFile).config.compilerOptions
const compiler = ts.convertCompilerOptionsFromJson(options, root).options
function runtimeClosure(entry: string, seen = new Set<string>()) {
  if (seen.has(entry)) return seen
  seen.add(entry)
  const file = ts.createSourceFile(entry, readFileSync(entry, 'utf8'), ts.ScriptTarget.Latest, true)
  const follow = (name: string) => {
    const resolved = ts.resolveModuleName(name, entry, compiler, ts.sys).resolvedModule?.resolvedFileName
    if (resolved?.startsWith(join(root, 'src') + '/')) runtimeClosure(resolved, seen)
  }
  for (const node of file.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly) continue
      const bindings = node.importClause?.namedBindings
      if (!node.importClause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.every((item) => item.isTypeOnly))
        continue
      follow(node.moduleSpecifier.text)
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.every((item) => item.isTypeOnly)) continue
      follow(node.moduleSpecifier.text)
    }
  }
  const dynamic = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0]))
      follow(node.arguments[0].text)
    ts.forEachChild(node, dynamic)
  }
  dynamic(file)
  return seen
}
it.each([
  'sourceOriginalRead',
  'goldEvidenceEncoding',
  'goldBindingRead',
  'datasetCaseRead',
  'datasetRead',
  'evaluationJobRead',
  'evalMatrixRead',
  'evaluationPlanRead',
  'evaluationRead',
  'evaluationAnalysisRead',
  'evaluationDefinitionRead',
  'evaluationDefinitionEncoding',
  'evaluationProtocolRead',
  'retrievalEvaluationMetadata',
  'feedbackRead',
  'answerEvidenceRead'
])('%s has no transitive Main, queue, model or lease import', (name) => {
  const files = [...runtimeClosure(join(root, `src/main/services/knowledgeHealth/${name}.ts`))].map((path) => relative(root, path))
  expect(
    files.filter((path) =>
      /src\/main\/(?:db\/index\.ts|services\/(?:jobs|jobExecutionAuthority|knowledgeHealth\/(?:access|vault|evaluation|evaluationExecution|evaluationScoring|evaluationDefinitions|sourceInput|datasets|goldEvidence|retention|traces|attribution)|ai\/(?:model|request|requestReader|providers|embedding|requestReadSession|contextPlan|evaluationChatControl|representationStore))\.ts)$/.test(
        path
      )
    )
  ).toEqual([])
})
