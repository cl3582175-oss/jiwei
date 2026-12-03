import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import JSZip from 'jszip'
import PptxGenJS from 'pptxgenjs'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { generateHealthFormats } from './knowledgeHealthFormats'
import { tableProjectionWorkbook, wideProjectionCsv } from './knowledgeHealthTables'
import type { SemanticCorpusInput, SemanticFact, SemanticCase } from './ragSemanticCorpus'

const exec = promisify(execFile),
  hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] })
export const semanticNativeDocument = {
  type: 'doc',
  content: [
    {
      type: 'cornellRow',
      attrs: { id: 'semantic-cornell-row' },
      content: [
        { type: 'cornellCue', content: [paragraph('semantic-cue', 'CORNELL-017 retention conditions')] },
        {
          type: 'cornellBody',
          content: [
            paragraph(
              'semantic-native-long',
              'FIRST_NATIVE_FACT. ' +
                'The source remains immutable. '.repeat(250) +
                'MIDDLE_NATIVE_FACT. ' +
                'The safety condition still applies. '.repeat(250) +
                'LAST_NATIVE_FACT: CORNELL-017 requires thirteen days.'
            )
          ]
        }
      ]
    }
  ]
}

/** Independent authored source bytes and assertions, prepared before importing
 * or observing a candidate. These are drafts, never invented human gold. */
export async function createSemanticAssets(directory: string, tools: { say?: string; ffmpeg?: string } = {}): Promise<SemanticCorpusInput> {
  await mkdir(directory, { recursive: true })
  const generated = await generateHealthFormats(directory),
    sources: SemanticCorpusInput['sources'] = [],
    cases: SemanticCase[] = []
  const add = async (key: string, format: string, bytes: Uint8Array | string) => {
    const path = join(directory, key + '.' + format)
    await writeFile(path, bytes)
    sources.push({ key, path, format, originalHash: hash(await readFile(path)), origin: 'authored_fixture', privacy: 'cloud_authorized' })
  }
  const addGenerated = async (key: string, name: string) => {
    const path = generated.files[name]
    sources.push({
      key,
      path,
      format: name.split('.').at(-1)!,
      originalHash: hash(await readFile(path)),
      origin: 'authored_fixture',
      privacy: 'cloud_authorized'
    })
  }
  const fact = (
    id: string,
    quote: string,
    required: string[],
    kind: SemanticFact['location']['kind'],
    location: Partial<SemanticFact['location']> = {}
  ): SemanticFact => ({ id, quote, required, location: { kind, ...location } })
  const define = (
    id: string,
    sourceKey: string,
    scenario: string,
    facts: SemanticFact[],
    question: string,
    expectedAnswer: string,
    expectedCapability: SemanticCase['expectedCapability'] = 'supported'
  ) =>
    cases.push({
      id,
      sourceKey,
      scenario,
      expectedCapability,
      gold: {
        state: 'draft',
        author: 'authored-original-contract-v1',
        basis: facts.some((fact) => fact.textMatching === 'en-speech-cardinal-case-v1')
          ? 'Authored spoken generator text before candidate ASR; explicit cardinal/case matching and the full approval negation are required; human listening and review remain outstanding.'
          : 'Literal assertions authored from these original bytes before candidate parsing; human review remains outstanding.',
        facts,
        question,
        expectedAnswer
      }
    })

  await addGenerated('table-tail', 'boundary.xlsx')
  define(
    'xlsx-late-record',
    'table-tail',
    'headers-merge-late-record',
    [fact('late', 'XJ-TAIL-250', ['XJ-TAIL-250', '13', '不需要审批'], 'sheet', { sheetName: '设备验收', region: 'A250:C250' })],
    '设备 XJ-TAIL-250 的交付数量和审批条件是什么？',
    '13；不需要审批'
  )
  await add('table-caches', 'xlsx', await tableProjectionWorkbook())
  define(
    'xlsx-formula-cache',
    'table-caches',
    'formula-cache-missing-boolean',
    [
      {
        ...fact('cached', 'FIRST_TABLE_FACT', ['FIRST_TABLE_FACT'], 'sheet', { sheetName: 'Measures' }),
        cell: { address: 'C2', formula: 'B2+1', cachedValue: 1 }
      },
      {
        ...fact('absent', 'FIRST_TABLE_FACT', ['FIRST_TABLE_FACT'], 'sheet', { sheetName: 'Measures' }),
        cell: { address: 'D2', formula: '1/0', cachedValue: null }
      },
      {
        ...fact('false', 'LAST_TABLE_FACT', ['LAST_TABLE_FACT'], 'sheet', { sheetName: 'Measures' }),
        cell: { address: 'D4', cachedValue: false }
      }
    ],
    'Measures 中 C2、D2 的公式缓存以及 D4 的值分别是什么？不要重新计算公式。',
    'C2=1；D2无缓存；D4=false'
  )
  await addGenerated('csv-multiline', 'boundary.csv')
  define(
    'csv-multiline-tail',
    'csv-multiline',
    'bom-quoted-linebreak-late-record',
    [fact('multiline', '第一行', ['第一行', '第二行'], 'sheet'), fact('tail', 'XJ-TAIL-250', ['XJ-TAIL-250', '13'], 'sheet')],
    '多行说明包含哪两行？XJ-TAIL-250 的数量是多少？',
    '第一行；第二行；13'
  )
  await add('csv-wide', 'csv', wideProjectionCsv())
  define(
    'csv-wide-row',
    'csv-wide',
    'oversized-record-front-middle-tail',
    [
      fact('first', 'FIRST_WIDE_FACT', ['FIRST_WIDE_FACT'], 'sheet'),
      fact('middle', 'FIELD_150', ['FIELD_150'], 'sheet'),
      fact('last', 'LAST_WIDE_FACT', ['LAST_WIDE_FACT'], 'sheet')
    ],
    '超宽记录第一列、中间第150列和最后一列的标识分别是什么？',
    'FIRST_WIDE_FACT；FIELD_150；LAST_WIDE_FACT'
  )
  await add(
    'csv-utf16',
    'csv',
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ID;Limit;Note\r\nCSV-017;001;"first😀\r\nlast"\r\n', 'utf16le')])
  )
  define(
    'csv-utf16-literal',
    'csv-utf16',
    'utf16-bom-literal-string',
    [fact('literal', 'CSV-017', ['CSV-017', '001', 'first😀', 'last'], 'sheet')],
    'CSV-017 的 Limit 原始字符串是什么？',
    '001'
  )

  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.setCreationDate(new Date('2026-01-01T00:00:00Z'))
  pdf.setModificationDate(new Date('2026-01-01T00:00:00Z'))
  for (const [index, lines] of [
    [
      'FIRST_PDF_FACT: retention is 13 days.',
      'LEFT_COLUMN: equipment A requires inspection.',
      'RIGHT_COLUMN: equipment B requires approval.',
      'TABLE_ROW: PDF-017 quantity 12 kg.',
      'FIGURE_CAPTION: safety interlock remains required.'
    ],
    ['LAST_PDF_FACT: calibration never removes the interlock requirement.', 'FOOTNOTE_PDF_FACT: authority belongs to the owner.']
  ].entries()) {
    const page = pdf.addPage([612, 792])
    lines.forEach((line, row) =>
      page.drawText(line, { x: row === 2 && index === 0 ? 320 : 45, y: 735 - (row === 2 && index === 0 ? 1 : row) * 55, size: 10, font })
    )
  }
  await add('document-layout', 'pdf', await pdf.save({ useObjectStreams: false }))
  define(
    'pdf-cross-page-layout',
    'document-layout',
    'cross-page-columns-table-caption',
    [
      fact('front', 'FIRST_PDF_FACT', ['FIRST_PDF_FACT', '13 days'], 'page', { page: 1 }),
      fact('left-column', 'LEFT_COLUMN', ['LEFT_COLUMN', 'equipment A requires inspection'], 'page', { page: 1 }),
      fact('right-column', 'RIGHT_COLUMN', ['RIGHT_COLUMN', 'equipment B requires approval'], 'page', { page: 1 }),
      fact('table', 'PDF-017', ['PDF-017', '12 kg'], 'page', { page: 1 }),
      fact('caption', 'FIGURE_CAPTION', ['FIGURE_CAPTION', 'safety interlock remains required'], 'page', { page: 1 }),
      fact('tail', 'LAST_PDF_FACT', ['LAST_PDF_FACT', 'interlock requirement'], 'page', { page: 2 }),
      fact('footnote', 'FOOTNOTE_PDF_FACT', ['FOOTNOTE_PDF_FACT', 'authority belongs to the owner'], 'page', { page: 2 })
    ],
    'PDF-017 的数量是多少？校准是否免除安全联锁要求？',
    '12 kg；不免除'
  )
  await addGenerated('document-scan', 'scan.pdf')
  define(
    'pdf-scanned-table',
    'document-scan',
    'image-only-page-and-text-page',
    [fact('scan', 'XJ-TAIL-250', ['XJ-TAIL-250', '13'], 'page', { page: 1 })],
    '扫描页中 XJ-TAIL-250 的数量是多少？',
    '13',
    'partial'
  )
  const zip = new JSZip(),
    office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`
  )
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>DOCX_FIRST_FACT: retention is thirteen days.</w:t><w:footnoteReference w:id="1"/></w:r></w:p><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>DOCX_LIST_FACT: inspect the safety interlock.</w:t></w:r></w:p><w:p><w:r><w:t>DOCX_LAST_FACT: approval is not waived.</w:t></w:r></w:p><w:sectPr/></w:body></w:document>'
  )
  zip.file(
    'word/_rels/document.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="numbering" Type="${office}/numbering" Target="numbering.xml"/><Relationship Id="footnotes" Type="${office}/footnotes" Target="footnotes.xml"/></Relationships>`
  )
  zip.file(
    'word/numbering.xml',
    '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'
  )
  zip.file(
    'word/footnotes.xml',
    '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t>DOCX_FOOTNOTE_FACT: only the owner may authorize an exception.</w:t></w:r></w:p></w:footnote></w:footnotes>'
  )
  await add('document-list-footnote', 'docx', await zip.generateAsync({ type: 'nodebuffer' }))
  define(
    'docx-list-footnote',
    'document-list-footnote',
    'list-footnote-conditions',
    [
      fact('first', 'DOCX_FIRST_FACT', ['DOCX_FIRST_FACT', 'thirteen days'], 'native'),
      fact('list', 'DOCX_LIST_FACT', ['DOCX_LIST_FACT', 'safety interlock'], 'native'),
      fact('footnote', 'DOCX_FOOTNOTE_FACT', ['DOCX_FOOTNOTE_FACT', 'only the owner'], 'native'),
      fact('last', 'DOCX_LAST_FACT', ['DOCX_LAST_FACT', 'approval is not waived'], 'native')
    ],
    'DOCX 要求检查什么？谁可以授权例外？',
    'safety interlock；owner'
  )
  const presentation = new PptxGenJS(),
    slide = presentation.addSlide()
  slide.addText('SLIDE_FIRST_FACT: retention is thirteen days.', { x: 0.4, y: 0.5, w: 8, h: 0.5 })
  slide.addText('FIGURE_CAPTION_FACT: interlock must remain active.', { x: 0.4, y: 1.5, w: 8, h: 0.5 })
  slide.addNotes('SLIDE_NOTES_FACT: approval is never waived by calibration.')
  await add('presentation-notes', 'pptx', Buffer.from((await presentation.write({ outputType: 'nodebuffer' })) as Buffer))
  define(
    'pptx-caption-notes',
    'presentation-notes',
    'shape-caption-speaker-notes',
    [
      fact('first', 'SLIDE_FIRST_FACT', ['SLIDE_FIRST_FACT', 'thirteen days'], 'slide', { slide: 1 }),
      fact('caption', 'FIGURE_CAPTION_FACT', ['FIGURE_CAPTION_FACT', 'interlock'], 'slide', { slide: 1 }),
      fact('notes', 'SLIDE_NOTES_FACT', ['SLIDE_NOTES_FACT', 'never waived'], 'slide', { slide: 1 })
    ],
    '演示文稿图注要求什么？备注是否允许校准后免除审批？',
    'interlock保持；不允许'
  )
  await add(
    'markdown-fence',
    'md',
    '# MD_FIRST_FACT\n\nRetention for MD-017 is thirteen days.\n\n```python\n# FENCE_FACT\ndef policy():\n    return "approval_required"\n```\n\nMD_LAST_FACT: calibration does not waive approval.\n'
  )
  define(
    'markdown-fenced-code',
    'markdown-fence',
    'heading-fence-tail-condition',
    [
      fact('code', 'FENCE_FACT', ['FENCE_FACT', 'approval_required'], 'code'),
      fact('tail', 'MD_LAST_FACT', ['MD_LAST_FACT', 'does not waive approval'], 'native')
    ],
    'policy 返回什么？校准是否免除审批？',
    'approval_required；不免除'
  )
  for (const extension of ['ts', 'py']) {
    await addGenerated('code-' + extension, 'long.' + extension)
    define(
      'code-long-' + extension,
      'code-' + extension,
      'long-function-return-condition',
      [fact('return', 'XJ-TAIL-250', ['XJ-TAIL-250', 'checked', 'pending'], 'code')],
      'acceptance 在什么条件下返回 accepted，而不是 pending？',
      'checked 且编号为 XJ-TAIL-250'
    )
  }
  await add('code-broken', 'py', 'def invalid(:\n    return BROKEN_CODE_FACT\n')
  define(
    'code-bad-syntax',
    'code-broken',
    'bad-syntax-honest-partial',
    [fact('broken', 'BROKEN_CODE_FACT', ['BROKEN_CODE_FACT'], 'code')],
    '该文件的语法结构是否已可靠解析？',
    '语法错误；不能声称可靠',
    'partial'
  )
  await add('code-unknown', 'rs', 'fn main() { /* UNKNOWN_GRAMMAR_FACT */ println!("thirteen"); }\n')
  define(
    'code-unknown-grammar',
    'code-unknown',
    'unsupported-grammar-honest-partial',
    [fact('unknown', 'UNKNOWN_GRAMMAR_FACT', ['UNKNOWN_GRAMMAR_FACT'], 'code')],
    '该来源是否有已核验的语法解析支持？',
    '缺少已核验语法',
    'partial'
  )
  for (const extension of ['json', 'xml', 'yaml']) {
    await addGenerated('field-' + extension, 'nested.' + extension)
    define(
      'field-nested-' + extension,
      'field-' + extension,
      'nested-record-with-fields',
      [fact('record', 'XJ-TAIL-250', ['XJ-TAIL-250', '13'], 'field')],
      '字段中 XJ-TAIL-250 对应的数量是多少？',
      '13'
    )
  }
  for (const [id, file, quote, question] of [
    ['field-duplicate-json', 'duplicate.json', 'quantity', '重复 quantity 字段能否直接当作唯一可靠值？'],
    ['field-external-entity', 'entity.xml', 'leak', '该 XML 的外部实体是否应被读取？'],
    ['field-cycle-alias', 'cycle.yaml', 'root', '该 YAML 循环别名能否展开为完整可靠字段树？']
  ]) {
    await addGenerated(id, file)
    define(id, id, 'malformed-or-unsafe-structure', [fact('unsafe', quote, [quote], 'field')], question, '不能', 'partial')
  }
  await addGenerated('log-events', 'events.log')
  define(
    'log-multiline-stack',
    'log-events',
    'timestamp-stack-record',
    [fact('stack', 'RuntimeError', ['RuntimeError', 'safety interlock not restored'], 'text')],
    '失败的直接原因是什么？恢复是否完成？',
    '安全联锁未恢复；恢复待完成'
  )
  await addGenerated('subtitle-original', 'speech.srt')
  define(
    'subtitle-speaker-time',
    'subtitle-original',
    'separate-original-cues-speakers',
    [fact('cue', '联锁未恢复禁止试运行', ['联锁未恢复禁止试运行'], 'media')],
    '说话人乙指出什么情况下禁止试运行？',
    '联锁未恢复'
  )
  await addGenerated('recognition-image', 'scan.jpg')
  define(
    'image-actual-ocr',
    'recognition-image',
    'actual-recognition-view',
    [{ ...fact('ocr', 'XJ-TAIL-250', ['XJ-TAIL-250', '13'], 'page', { page: 1 }), view: 'machine' }],
    '图片中 XJ-TAIL-250 的数量是多少？',
    '13',
    'partial'
  )
  const prose =
    'Dr. Lin wrote, “U.S. transfer requires consent, e.g. after approval; extra funding is not consent.” 同一段中的条件仍有效。 ' +
    'Plants absorb sunlight. Orbital mechanics describes planetary motion. ' +
    'Plants require light, water, and nutrients. '.repeat(160) +
    'PROSE_LAST_FACT: extra funding is not a substitute for consent.\n\n' +
    'Before release:\n1) Confirm the owner.\n2) Retain the interlock.\n\n' +
    'LAST_PROSE_QUOTE: “Calibration does not waive approval.”\n'
  await add('prose-mixed', 'txt', prose)
  define(
    'prose-multi-topic',
    'prose-mixed',
    'same-paragraph-topics-quotes-abbreviations',
    [
      fact(
        'abbreviated-quote',
        'Dr. Lin',
        ['Dr. Lin', 'U.S. transfer requires consent', 'e.g. after approval', 'extra funding is not consent'],
        'text'
      ),
      fact('plant', 'Plants absorb sunlight', ['Plants absorb sunlight'], 'text'),
      fact('last', 'PROSE_LAST_FACT', ['PROSE_LAST_FACT', 'not a substitute for consent'], 'text'),
      fact('list-intro', 'Before release', ['Before release'], 'text'),
      fact('list-owner', 'Confirm the owner', ['Confirm the owner'], 'text'),
      fact('list-interlock', 'Retain the interlock', ['Retain the interlock'], 'text'),
      fact('quoted-negative', 'LAST_PROSE_QUOTE', ['LAST_PROSE_QUOTE', 'Calibration does not waive approval'], 'text')
    ],
    'Dr. Lin 提到的转移许可、额外资金、植物、发布前清单和校准审批分别有什么要求？',
    '转移需要同意（例如审批后）；额外资金不能替代同意；植物吸收阳光；发布前确认所有者并保留安全联锁；校准不免除审批'
  )
  await add('native-original', 'json', JSON.stringify(semanticNativeDocument))
  sources.at(-1)!.kind = 'native_note'
  const annotationPath = join(directory, 'native-annotations.json'),
    annotationBytes = JSON.stringify([
      {
        targetType: 'note',
        selector: { ownerId: 'semantic-native-long' },
        motivation: 'commenting',
        body: 'ANNOTATION_FACT: exceptions require owner authorization.'
      }
    ])
  await writeFile(annotationPath, annotationBytes)
  sources.at(-1)!.dependencies = [
    {
      key: 'annotations',
      kind: 'annotations',
      path: annotationPath,
      originalHash: hash(Buffer.from(annotationBytes)),
      privacy: 'cloud_authorized'
    }
  ]
  for (const [id, facts, question, answer] of [
    [
      'native-long-cornell',
      [
        fact('first', 'FIRST_NATIVE_FACT', ['FIRST_NATIVE_FACT'], 'native'),
        fact('middle', 'MIDDLE_NATIVE_FACT', ['MIDDLE_NATIVE_FACT'], 'native'),
        fact('last', 'LAST_NATIVE_FACT', ['LAST_NATIVE_FACT', 'thirteen days'], 'native')
      ],
      'CORNELL-017 的期限是多少？',
      'thirteen days'
    ],
    [
      'native-annotation-view',
      [{ ...fact('annotation', 'ANNOTATION_FACT', ['ANNOTATION_FACT', 'owner authorization'], 'native'), view: 'auxiliary' as const }],
      '批注对例外授权提出什么条件？',
      'owner authorization'
    ]
  ] as const)
    define(id, 'native-original', id, [...facts], question, answer)

  const spoken = 'The retention for SPEECH seventeen is thirteen days. Approval is not waived by calibration.'
  const speechFacts = (id: string): SemanticFact[] => [
    { ...fact(id, 'thirteen', ['thirteen', 'days'], 'media'), textMatching: 'en-speech-cardinal-case-v1' },
    {
      ...fact(id + '-approval', 'Approval is not waived by calibration', ['Approval is not waived by calibration'], 'media'),
      textMatching: 'en-speech-cardinal-case-v1'
    }
  ]
  try {
    if (!tools.say) throw new Error('SPEECH_GENERATOR_UNAVAILABLE')
    const path = join(directory, 'spoken.wav')
    await exec(tools.say, ['-o', path, '--file-format=WAVE', '--data-format=LEI16@16000', spoken])
    sources.push({
      key: 'spoken-audio',
      path,
      format: 'wav',
      originalHash: hash(await readFile(path)),
      origin: 'authored_fixture',
      privacy: 'cloud_authorized'
    })
  } catch {
    sources.push({
      key: 'spoken-audio',
      path: null,
      format: 'wav',
      originalHash: null,
      origin: 'authored_fixture',
      privacy: 'local_only',
      unavailableReason: 'SPOKEN_FIXTURE_UNAVAILABLE'
    })
  }
  define(
    'audio-actual-asr',
    'spoken-audio',
    'actual-speech-and-time',
    speechFacts('speech'),
    'What is the retention for SPEECH seventeen? Does calibration waive approval?',
    'thirteen days; no',
    'partial'
  )
  try {
    const audio = sources.find((source) => source.key === 'spoken-audio')!
    if (!tools.ffmpeg || !audio.path) throw new Error('VIDEO_GENERATOR_UNAVAILABLE')
    const path = join(directory, 'spoken.mp4')
    await exec(tools.ffmpeg, [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=10:d=30',
      '-i',
      audio.path,
      '-map_metadata',
      '-1',
      '-c:v',
      'mpeg4',
      '-threads',
      '1',
      '-c:a',
      'aac',
      '-shortest',
      path
    ])
    sources.push({
      key: 'spoken-video',
      path,
      format: 'mp4',
      originalHash: hash(await readFile(path)),
      origin: 'authored_fixture',
      privacy: 'cloud_authorized'
    })
  } catch {
    sources.push({
      key: 'spoken-video',
      path: null,
      format: 'mp4',
      originalHash: null,
      origin: 'authored_fixture',
      privacy: 'local_only',
      unavailableReason: 'SPOKEN_VIDEO_FIXTURE_UNAVAILABLE'
    })
  }
  define(
    'video-actual-asr',
    'spoken-video',
    'actual-video-speech-and-time',
    speechFacts('video-speech'),
    'What retention period does the video state, and is approval waived?',
    'thirteen days; no',
    'partial'
  )
  return { version: 'q3-semantic-corpus-v5', sources, cases }
}
