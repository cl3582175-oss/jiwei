import { expect, it } from 'vitest'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { extractRawText, convertToHtml } from 'mammoth'
import { PDFDocument } from 'pdf-lib'
import { createSemanticAssets } from './ragSemanticAssets'
import { freezeSemanticCorpus, semanticReport } from './ragSemanticCorpus'

it('freezes all required format scenarios before parsing, including explicit missing speech cells and authored annotation provenance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-assets-'))
  try {
    const input = await createSemanticAssets(directory),
      corpus = await freezeSemanticCorpus(input)
    expect(corpus.cases.map((item) => item.id)).toEqual([
      'xlsx-late-record',
      'xlsx-formula-cache',
      'csv-multiline-tail',
      'csv-wide-row',
      'csv-utf16-literal',
      'pdf-cross-page-layout',
      'pdf-scanned-table',
      'docx-list-footnote',
      'pptx-caption-notes',
      'markdown-fenced-code',
      'code-long-ts',
      'code-long-py',
      'code-bad-syntax',
      'code-unknown-grammar',
      'field-nested-json',
      'field-nested-xml',
      'field-nested-yaml',
      'field-duplicate-json',
      'field-external-entity',
      'field-cycle-alias',
      'log-multiline-stack',
      'subtitle-speaker-time',
      'image-actual-ocr',
      'prose-multi-topic',
      'native-long-cornell',
      'native-annotation-view',
      'audio-actual-asr',
      'video-actual-asr'
    ])
    const report = semanticReport(corpus, [])
    expect(report.counts).toMatchObject({ expected: 168, passed: 0, blocked: 12, not_run: 156 })
    expect(report.goldReview).toEqual({ expected: 28, confirmed: 0, draft: 28 })
    expect(corpus.version).toBe('q3-semantic-corpus-v5')
    for (const id of ['audio-actual-asr', 'video-actual-asr']) {
      const speech = corpus.cases.find((item) => item.id === id)!
      expect(speech.gold.state).toBe('draft')
      expect(speech.gold.facts).toHaveLength(2)
      expect(speech.gold.facts.every((fact) => fact.textMatching === 'en-speech-cardinal-case-v1')).toBe(true)
      expect(speech.gold.facts.flatMap((fact) => fact.required)).toEqual(['thirteen', 'days', 'Approval is not waived by calibration'])
    }
    const path = (key: string) => corpus.sources.find((source) => source.key === key)!.path!
    const word = await extractRawText({ buffer: await readFile(path('document-list-footnote')) })
    expect(word.value).toContain('DOCX_LIST_FACT: inspect the safety interlock.')
    // Mammoth's raw-text walker omits note references; its independent OOXML
    // reader resolves referenced footnotes when converting the actual package.
    const html = await convertToHtml({ buffer: await readFile(path('document-list-footnote')) })
    expect(html.value).toContain('DOCX_FOOTNOTE_FACT: only the owner may authorize an exception.')
    const slides = await JSZip.loadAsync(await readFile(path('presentation-notes')))
    expect(await slides.file('ppt/notesSlides/notesSlide1.xml')!.async('string')).toContain('SLIDE_NOTES_FACT: approval is never waived')
    const pdf = await PDFDocument.load(await readFile(path('document-layout')))
    expect(pdf.getPageCount()).toBe(2)
    expect((await readFile(path('csv-utf16'))).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]))
    const native = JSON.parse(await readFile(path('native-original'), 'utf8'))
    expect(native.content[0].type).toBe('cornellRow')
    expect(native.content[0].content[1].content[0].content[0].text).toContain('LAST_NATIVE_FACT: CORNELL-017 requires thirteen days.')
    const annotations = corpus.sources
      .find((source) => source.key === 'native-original')!
      .dependencies?.find((dependency) => dependency.kind === 'annotations')
    expect(annotations, 'annotation gold has its own original bytes before any parser/candidate runs').toBeDefined()
    expect(JSON.parse(await readFile(annotations!.path, 'utf8'))).toEqual([
      {
        targetType: 'note',
        selector: { ownerId: 'semantic-native-long' },
        motivation: 'commenting',
        body: 'ANNOTATION_FACT: exceptions require owner authorization.'
      }
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
