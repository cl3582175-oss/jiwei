import { describe, expect, it } from 'vitest'
import { textRecordHeadings } from '../../lib/textRecordHeadings'
import {
  namedRecordRows,
  recordAnswerCatalog,
  recordSelectionStream,
  recoverRecordAnswer,
  renderRecordSelection,
  bindRecordProseCitations
} from './recordAnswer'

const text = [
  'Warehouse register',
  'Facility: North depot\tCode: N',
  '\tOperation: Receive stock\tOwner: Loading bay',
  '\t\tInspect delivery.',
  '\tOperation: Reconcile stock\tOwner: Accounts',
  '\t\tFile the signed report.',
  'Authority:',
  'Only the duty officer may sign.',
  'Other register',
  'Facility: South depot\tCode: S',
  '\tOperation: Receive stock\tOwner: Dispatch',
  '\t\tBorrow the pallet truck.'
].join('\r\n')
const question = 'According to “Warehouse register”, who may sign, and what happens on receipt?'
const rows = () => namedRecordRows(question, text, textRecordHeadings(text), 7)

describe('factual lookup in a named source record', () => {
  it('keeps literal duties, authority and their source headings inside the named record', () => {
    const selected = rows()
    expect(selected.find((row) => row.id === '7.4')).toMatchObject({
      title: 'Warehouse register',
      section: 'Receive stock',
      text: 'Inspect delivery.'
    })
    expect(selected.find((row) => row.id === '7.6')?.section).toBe('Reconcile stock')
    expect(selected.find((row) => row.id === '7.8')?.section).toBe('Authority')
    expect(selected.some((row) => row.text.includes('truck'))).toBe(false)
    expect(namedRecordRows('Explain “Other policy”', text, textRecordHeadings(text), 7)).toEqual([])
    expect(namedRecordRows(question, text, [], 7)).toEqual([])
  })
  it('renders only selected original rows under their real headings and binds every quote', () => {
    const selected = rows()
    const reply = renderRecordSelection('SOURCE_ROWS 7.8,7.4', selected, new Map([[7, text]]))
    expect(reply).toContain('Authority')
    expect(reply).toContain('Only the duty officer may sign. [7]')
    expect(reply).toContain('Inspect delivery. [7]')
    expect(reply).not.toContain('signed report')
    for (const invalid of ['SOURCE_ROWS 7.4,7.99', 'SOURCE_ROWS 7.4,7.4', 'SOURCE_ROWS 7.4 then file it', 'SOURCE_ROWS 7.4,8.1']) {
      expect(renderRecordSelection(invalid, selected, new Map([[7, text]]))).toBeNull()
    }
    expect(renderRecordSelection('SOURCE_ROWS 7.4', selected, new Map())).toBeNull()
    expect(renderRecordSelection('SOURCE_ROWS 7.4', selected, new Map([[7, text.replace('Inspect', 'Skip')]]))).toBeNull()
  })
  it('uses public passage citations in the recovery catalog, including a title from an adjacent passage', () => {
    const section = rows().filter((r) => r.section === 'Receive stock')
    const split = section.map((r) => ({ ...r, titleCitation: { n: 3, sourceText: 'Warehouse register' } }))
    expect(recordAnswerCatalog(split, 'prose')).toEqual([
      {
        title: 'Warehouse register',
        section: 'Receive stock',
        titleCitation: '[3]',
        citation: '[7]',
        rows: ['Operation: Receive stock\tOwner: Loading bay', 'Inspect delivery.']
      }
    ])
    expect(recordAnswerCatalog(section, 'prose')[0]).toMatchObject({ titleCitation: '[7]', citation: '[7]' })
  })

  it('binds row references in recovery prose only to currently delivered originals', () => {
    const title = { n: 3, sourceText: 'Warehouse register' }
    const split = rows().map((row) => ({ ...row, titleCitation: title }))
    const sent = new Map([
      [3, title.sourceText],
      [7, text]
    ])
    const reply = 'Inspect first [7.4]. Sign off〔7.8〕. File the report［7.6］. Version 7.4 [7].'
    expect(bindRecordProseCitations(reply, split, sent)).toEqual({
      ok: true,
      text: 'Inspect first [3][7]. Sign off[3][7]. File the report[3][7]. Version 7.4 [7].'
    })
    expect(bindRecordProseCitations('No changes: 7.4 [7].', [], new Map())).toMatchObject({ ok: true, text: 'No changes: 7.4 [7].' })
    expect(bindRecordProseCitations('Inspect [7.4], then sign [7.99].', split, sent)).toMatchObject({ ok: false, reason: 'unknown_row' })
    expect(bindRecordProseCitations('Inspect [7.4].', split, new Map([[7, text]]))).toMatchObject({ ok: false, reason: 'delivery' })
    expect(
      bindRecordProseCitations(
        'Inspect [7.4].',
        split,
        new Map([
          [3, title.sourceText],
          [7, 'changed']
        ])
      )
    ).toMatchObject({ ok: false, reason: 'delivery' })
    expect(bindRecordProseCitations('Inspect [7.4].', [...split, ...split], sent)).toMatchObject({ ok: false, reason: 'ambiguous' })
    const literal = text.replace('Inspect delivery.', 'Rule [7.4].')
    const literalRows = namedRecordRows(question, literal, textRecordHeadings(literal), 7)
    expect(bindRecordProseCitations('Follow rule [7.4] [7].', literalRows, new Map([[7, literal]]))).toMatchObject({
      ok: true,
      text: 'Follow rule [7.4] [7].'
    })
  })

  it('resolves request-local integers to complete delivered rows in selection and recovery', () => {
    const sourceRows = rows()
    const selected = [sourceRows[1], sourceRows.at(-1)!]
    const sent = new Map([[7, text]])
    const catalog = recordAnswerCatalog(selected, 'numbered')
    expect(catalog.map((group) => group.rows).flat()).toEqual([
      { number: 1, text: 'Inspect delivery.' },
      { number: 2, text: 'Only the duty officer may sign.' }
    ])
    const expected = renderRecordSelection('SOURCE_ROWS 7.8,7.4', selected, sent)
    expect(expected).toContain('Only the duty officer may sign. [7]')
    expect(renderRecordSelection('SOURCE_ROWS [2,1]', selected, sent)).toBe(expected)
    expect(recoverRecordAnswer('{"rows":[2,1]}', selected, sent)).toEqual({ ok: true, text: expected })
    for (const invalid of [
      '{"rows":[0]}',
      '{"rows":[3]}',
      '{"rows":[2,2]}',
      '{"rows":["2"]}',
      '{"rows":[1],"condition":"sign first"}',
      '{"rows":[1]} then sign'
    ]) {
      expect(recoverRecordAnswer(invalid, selected, sent).ok).toBe(false)
    }
    expect(recoverRecordAnswer('{"rows":[1]}', selected, new Map([[7, text.slice(1)]])).ok).toBe(false)
    expect(recoverRecordAnswer('{"rows":[1]}', [...selected, selected[0]], sent).ok).toBe(false)
  })

  it('recovers a selection using exact source quotes and keeps a proposed prerequisite out of the answer', () => {
    const selected = rows(),
      sent = new Map([[7, text]])
    const quotes =
      'SOURCE_QUOTES ' +
      JSON.stringify([
        ['[7]', 'Inspect delivery.'],
        ['[7]', 'Only the duty officer may sign.']
      ])
    const expected = renderRecordSelection('SOURCE_ROWS 7.4,7.8', selected, sent)
    expect(expected).toContain('Only the duty officer may sign. [7]')
    for (const value of [
      quotes,
      'You must inspect [7.4] before anyone signs [7.8].',
      'The rules say “Inspect delivery.” and “Only the duty officer may sign.” [7] so the first must precede the second.',
      'Inspect delivery. [7]\nOnly the duty officer may sign. [7]'
    ]) {
      expect(recoverRecordAnswer(value, selected, sent)).toEqual({ ok: true, text: expected })
    }
    for (const value of [
      quotes + '\nThen sign.',
      quotes.replace('[7]', '[6]'),
      quotes.replace('Inspect delivery.', 'Inspect first.'),
      'Inspection is required before signing. [7]'
    ]) {
      expect(recoverRecordAnswer(value, selected, sent).ok).toBe(false)
    }
    expect(recoverRecordAnswer(quotes, selected, new Map()).ok).toBe(false)
    expect(recoverRecordAnswer(quotes, [...selected, ...selected], sent).ok).toBe(false)
  })

  it('holds the reserved marker through a colon delimiter and validates every selected row', () => {
    const delivered = new Map([[7, text]])
    for (const delimiter of [': ', '：', '  ', '\t']) {
      const stream = recordSelectionStream()
      const selector = 'SOURCE_ROWS' + delimiter + '7.4,7.8'
      for (const ch of selector) expect(stream.push(ch)).toBe('')
      expect(renderRecordSelection(stream.pending, rows(), delivered)).toBe(renderRecordSelection('SOURCE_ROWS 7.4,7.8', rows(), delivered))
    }
    const invalid = recordSelectionStream()
    expect(invalid.push('SOURCE_ROWS: 7.99')).toBe('')
    expect(renderRecordSelection(invalid.pending, rows(), delivered)).toBeNull()
  })
  it('withholds selectors across stream fragments and leaves ordinary prose intact', () => {
    const stream = recordSelectionStream()
    expect(stream.push('  SO')).toBe('')
    expect(stream.push('URCE_ROWS 7.')).toBe('')
    expect(stream.push('4')).toBe('')
    expect(stream.pending).toBe('  SOURCE_ROWS 7.4')
    const prose = recordSelectionStream()
    expect(prose.push('S')).toBe('')
    expect(prose.push('ome ordinary text.')).toBe('Some ordinary text.')
    expect(prose.pending).toBe('')
  })
})
