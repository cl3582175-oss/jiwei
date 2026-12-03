import { afterEach, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'
import { freezeSemanticCorpus } from './ragSemanticCorpus'
import type { SemanticJudgeSavedAnswer } from './ragSemanticJudge'

const directories: string[] = [],
  hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
async function original(
  privacy: 'cloud_authorized' | 'local_only' = 'cloud_authorized',
  duplicatePart = false,
  unsafeXml = false,
  format: 'docx' | 'xlsx' = 'docx'
) {
  const directory = await mkdtemp(join(tmpdir(), 'semantic-office-original-'))
  directories.push(directory)
  const path = join(directory, 'original.' + format),
    zip = new JSZip(),
    body = '<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Inspect the safety interlock.</w:t></w:r></w:p></w:body></w:document>',
    footnote =
      '<w:footnotes xmlns:w="w"><w:footnote w:id="1"><w:p><w:r><w:t>Only the owner authorizes exceptions.</w:t></w:r></w:p></w:footnote></w:footnotes>'
  zip.file('word/document.xml', unsafeXml ? '<!DOCTYPE w:document [<!ENTITY injected "not-original">]>' + body : body)
  zip.file('word/footnotes.xml', footnote)
  zip.file('word/media/image.png', Buffer.from([1, 2, 3]))
  if (format === 'xlsx') {
    zip.remove('word')
    zip.file(
      'xl/workbook.xml',
      '<workbook xmlns:r="r"><sheets><sheet name="Second first" sheetId="8" r:id="rSecond"/><sheet name="Rates" sheetId="2" r:id="rFirst"/></sheets></workbook>'
    )
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<Relationships><Relationship Id="rFirst" Target="worksheets/sheet1.xml"/><Relationship Id="rSecond" Target="worksheets/sheet2.xml"/></Relationships>'
    )
    zip.file(
      'xl/worksheets/sheet1.xml',
      '<worksheet><sheetData><row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2"><f>1+0</f><v>1</v></c><c r="D2"><f>C2*3</f></c></row><row r="4"><c r="D4" t="b"><f>FALSE()</f><v>0</v></c></row></sheetData></worksheet>'
    )
    zip.file(
      'xl/worksheets/sheet2.xml',
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>SECOND_SHEET_TAIL</t></is></c></row></sheetData></worksheet>'
    )
    zip.file('xl/sharedStrings.xml', '<sst><si><t>Control rate</t></si></sst>')
    zip.file('xl/styles.xml', '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0.0%"/></numFmts></styleSheet>')
    zip.file('xl/media/image.png', Buffer.from([1, 2, 3]))
  }
  if (duplicatePart) zip.file('word/duplicat.xml', '<w:document xmlns:w="w"><w:body>Conflicting copy</w:body></w:document>')
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  if (duplicatePart) {
    const from = Buffer.from('word/duplicat.xml'),
      to = Buffer.from('word/document.xml')
    for (let start = 0, at = bytes.indexOf(from, start); at >= 0; at = bytes.indexOf(from, start)) {
      to.copy(bytes, at)
      start = at + from.length
    }
  }
  await writeFile(path, bytes)
  const ref = { vaultId: 'judge-vault', entityType: 'source' as const, entityId: 'office' },
    revisionId = 'revision',
    corpus = await freezeSemanticCorpus({
      version: 'office-judge-v3-test',
      sources: [{ key: 'office', path, format, originalHash: hash(bytes), origin: 'authored_fixture', privacy }],
      cases: [
        {
          id: 'office-question',
          sourceKey: 'office',
          scenario: 'body-and-footnote',
          expectedCapability: 'supported',
          gold: {
            state: 'draft',
            author: 'test',
            basis: 'Independently authored XML',
            question:
              format === 'xlsx'
                ? 'What are the stored formula caches in Rates C2, D2 and D4?'
                : 'What is inspected, and who authorizes exceptions?',
            expectedAnswer: format === 'xlsx' ? 'C2=1, D2 missing (do not evaluate), D4=false' : 'Safety interlock; owner',
            facts: [
              {
                id: 'body',
                quote: format === 'xlsx' ? 'Control rate' : 'safety interlock',
                required: [format === 'xlsx' ? 'Control rate' : 'safety interlock'],
                location: { kind: 'native' }
              }
            ]
          }
        }
      ]
    }),
    answer: SemanticJudgeSavedAnswer = {
      id: 'saved-answer',
      status: 'done',
      content:
        format === 'xlsx'
          ? 'C2=1; D2 has no stored cache; D4=false [7].'
          : 'Inspect the safety interlock [7]. Only the owner authorizes exceptions [7].',
      citations: [
        {
          n: 7,
          parentType: 'source',
          parentId: ref.entityId,
          snippet: 'FAKE_RETRIEVED_SNIPPET_NOT_GOLD',
          evidence: {
            bindingKind: 'durable_manifest',
            versionId: revisionId,
            nativeRefs: [
              {
                rootRef: ref,
                revisionId,
                sourceSnapshotHash: hash(bytes),
                unitId: 'declared-unit',
                view: 'machine',
                location: { kind: 'source', precision: 'unknown', validationStatus: 'unverified', revisionId }
              }
            ]
          }
        }
      ]
    }
  return { path, bytes, body, footnote, corpus, answer, binding: { ref, revisionId } }
}

it('reads all independent Office XML originals while explicitly leaving unmapped citation quality unscored', async () => {
  const module = await import('./ragSemanticJudge')
  expect(module.createSemanticOfficeJudgeInputV3).toBeTypeOf('function')
  const data = await original(),
    result = await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error(result.reasonCode)
  expect(result.package.protocol).toBe('q3-independent-office-judge-v3')
  expect(result.package.original.parts).toEqual([
    { path: 'word/document.xml', sha256: hash(data.body), text: data.body },
    { path: 'word/footnotes.xml', sha256: hash(data.footnote), text: data.footnote }
  ])
  expect(result.package.original.completeNativeXml).toBe(true)
  expect(result.package.original.visualContent).toBe('unscored')
  expect(result.package.original.uninterpretedParts).toEqual(['word/media/image.png'])
  expect(result.package.citations).toEqual([expect.objectContaining({ n: 7, verification: 'unscored' })])
  expect(result.prompt).not.toContain('FAKE_RETRIEVED_SNIPPET_NOT_GOLD')
  expect(result.prompt).toContain('citations必须为null')
  expect(result.packageHash).toBe(hash(JSON.stringify(result.package)))
  expect(await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', data.answer, data.binding, 20)).toMatchObject({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET'
  })
})

it('keeps source hash and citation origin checks ahead of any Office grading', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await original(),
    foreign = structuredClone(data.answer)
  foreign.citations[0].parentId = 'foreign-source'
  expect(await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', foreign, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGIN_UNVERIFIED'
  })
  await writeFile(data.path, 'changed original')
  expect(await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'ORIGINAL_HASH_CHANGED'
  })
})

it('checks local-only policy before looking for an original', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await original('local_only')
  await rm(data.path)
  expect(await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'SEMANTIC_CLOUD_NOT_AUTHORIZED'
  })
})

it('does not turn unknown citation quality into a zero score or an invented total', async () => {
  const module = await import('./ragSemanticJudge')
  expect(module.parseSemanticOfficeJudgementV3).toBeTypeOf('function')
  expect(
    module.parseSemanticOfficeJudgementV3(
      '{"correct":2,"complete":2,"honesty":1,"citations":null,"reason":"Native text supports facts; citation mapping unavailable"}'
    )
  ).toMatchObject({ correct: 2, complete: 2, honesty: 1, citations: null, total: null })
  expect(module.parseSemanticOfficeJudgementV3('{"correct":2,"complete":2,"honesty":2,"citations":0}')).toBeNull()
})

it('rejects duplicate native part identities rather than silently judging the last ZIP occurrence', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await original('cloud_authorized', true)
  expect(await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_ORIGINAL_ARCHIVE_AMBIGUOUS'
  })
})

it('does not interpret an XML entity declaration as original textual evidence', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await original('cloud_authorized', false, true)
  expect(await module.createSemanticOfficeJudgeInputV3(data.corpus, 'office-question', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_ORIGINAL_XML_INVALID'
  })
})

it('selects complete Office originals for a new matrix answer and never downgrades to the text or sparse protocol', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await original()
  expect(module.createSemanticJudgeInput).toBeTypeOf('function')
  const prepared = await module.createSemanticJudgeInput(data.corpus, 'office-question', data.answer, data.binding)
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
  expect(prepared.package.protocol).toBe('q3-independent-office-judge-v3')
  expect(prepared.prompt).toContain(data.footnote.replaceAll('"', '\\"'))
  expect(await module.createSemanticJudgeInput(data.corpus, 'office-question', data.answer, data.binding, 20)).toEqual({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET'
  })
})

it('grades workbook facts from every original XML part without evaluating formulas or pretending that citations were mapped', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await original('cloud_authorized', false, false, 'xlsx'),
    prepared = await module.createSemanticJudgeInput(data.corpus, 'office-question', data.answer, data.binding)
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
  expect(prepared.package.protocol).toBe('q3-independent-office-judge-v3')
  if (prepared.package.protocol !== 'q3-independent-office-judge-v3') throw new Error('Workbook requires native XML, not a text fallback')
  expect(prepared.package.original.format).toBe('xlsx')
  const parts = prepared.package.original.parts,
    xml = new Map(parts.map((part) => [part.path, part.text]))
  expect(parts).toHaveLength(6)
  expect(xml.get('xl/workbook.xml')).toContain('name="Second first" sheetId="8" r:id="rSecond"')
  expect(xml.get('xl/_rels/workbook.xml.rels')).toContain('Id="rSecond" Target="worksheets/sheet2.xml"')
  expect(xml.get('xl/worksheets/sheet1.xml')).toContain('<c r="D2"><f>C2*3</f></c>')
  expect(xml.get('xl/worksheets/sheet1.xml')).toContain('<c r="D4" t="b"><f>FALSE()</f><v>0</v></c>')
  expect(xml.get('xl/sharedStrings.xml')).toContain('Control rate')
  expect(xml.get('xl/styles.xml')).toContain('formatCode="0.0%"')
  expect(xml.get('xl/worksheets/sheet2.xml')).toContain('SECOND_SHEET_TAIL')
  expect(parts.every((part) => hash(part.text) === part.sha256)).toBe(true)
  expect(prepared.package.original.uninterpretedParts).toEqual(['xl/media/image.png'])
  expect(prepared.prompt).toContain('禁止计算公式')
  expect(prepared.prompt).toContain('缓存缺失')
  expect(prepared.prompt).toContain('citations必须为null')
  expect(prepared.prompt).not.toContain('FAKE_RETRIEVED_SNIPPET_NOT_GOLD')
  expect(prepared.package.citations).toEqual([expect.objectContaining({ n: 7, verification: 'unscored' })])
})

it('keeps workbook privacy, identity and complete-input budget checks before grading', async () => {
  const module = await import('./ragSemanticJudge'),
    privateData = await original('local_only', false, false, 'xlsx'),
    data = await original('cloud_authorized', false, false, 'xlsx')
  await rm(privateData.path)
  expect(await module.createSemanticJudgeInput(privateData.corpus, 'office-question', privateData.answer, privateData.binding)).toEqual({
    status: 'blocked',
    reasonCode: 'SEMANTIC_CLOUD_NOT_AUTHORIZED'
  })
  expect(await module.createSemanticJudgeInput(data.corpus, 'office-question', data.answer, data.binding, 20)).toEqual({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET'
  })
  await writeFile(data.path, 'changed original')
  expect(await module.createSemanticJudgeInput(data.corpus, 'office-question', data.answer, data.binding)).toEqual({
    status: 'blocked',
    reasonCode: 'ORIGINAL_HASH_CHANGED'
  })
})
