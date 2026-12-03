import { describe, expect, it } from 'vitest'
import { nativeSourceSelector, readSourceSelector, selectorFromParams, selectorLocator, SourceSelectorSchema } from './sourceTarget'

const position = { revisionId: '01900000-0000-7000-8000-000000000001', precision: 'exact', validationStatus: 'verified' }
describe('native to legacy source navigation', () => {
  it('converts explicit milliseconds to seconds without dropping zero or fractions', () => {
    for (const [startMs, endMs] of [
      [0, 0],
      [0, 1250],
      [1500.25, 2999.75]
    ]) {
      const location = { ...position, kind: 'media', startMs, endMs }
      expect(nativeSourceSelector(location, position.revisionId)).toEqual({
        status: 'available',
        selector: { t: [startMs / 1000, endMs / 1000] }
      })
      expect(selectorFromParams(new URLSearchParams({ target: JSON.stringify(location) }))).toEqual({})
    }
  })
  it('preserves page ranges without claiming original rectangle precision', () => {
    expect(nativeSourceSelector({ ...position, kind: 'page', page: 2, pageEnd: 5 }, position.revisionId)).toEqual({
      status: 'available',
      selector: { page: 2, pageEnd: 5 }
    })
    expect(readSourceSelector({ ...position, kind: 'page', page: 2 })).toBeUndefined()
    expect(nativeSourceSelector({ ...position, precision: 'unit', kind: 'page', page: 1 }, position.revisionId)).toEqual({
      status: 'available',
      selector: { page: 1 }
    })
  })
  it('requires actual caller revision attestation and refuses generic canonical targets', () => {
    const location = { ...position, kind: 'page', page: 3 }
    for (const revision of [undefined, null, '', 'legacy', '01900000-0000-7000-8000-000000000002']) {
      expect(nativeSourceSelector(location, revision)).toMatchObject({ status: 'unavailable', reasonCode: expect.any(String) })
    }
    expect(selectorFromParams(new URLSearchParams({ target: JSON.stringify(location), page: '1' }))).toEqual({})
    expect(readSourceSelector({ ...location, quote: 'must not become legacy quote' })).toBeUndefined()
  })
  it('rejects invalid and unverified locations instead of clamping or inventing precision', () => {
    for (const extra of [
      { startMs: -1 },
      { endMs: -1 },
      { startMs: Infinity },
      { endMs: NaN },
      { startMs: 20 },
      { revisionId: 'legacy' },
      { validationStatus: 'unverified' },
      { validationStatus: 'restricted' },
      { validationStatus: 'invalid' },
      { precision: 'unknown' },
      { precision: 'source' }
    ]) {
      const location = { ...position, kind: 'media', startMs: 0, endMs: 10, ...extra }
      expect(nativeSourceSelector(location, position.revisionId).status).toBe('unavailable')
      expect(readSourceSelector(location)).toBeUndefined()
    }
  })
  it('does not pretend new sheet/slide/line/field/native viewers exist or copy native body', () => {
    for (const coordinates of [
      { kind: 'sheet', sheetId: 's', sheetName: 'private sheet', region: 'A1', rowStart: 1, rowEnd: 1, columnStart: 1, columnEnd: 1 },
      { kind: 'slide', slide: 1, shapeId: 'shape' },
      { kind: 'code', fileIdentity: 'f', lineStart: 1, lineEnd: 2, byteStart: 0, byteEnd: 9, symbol: 'private' },
      { kind: 'field', fieldPath: ['private'], start: 0, end: 1 },
      { kind: 'native', recordId: 'r', blockId: 'b' },
      { kind: 'block', blockId: 'b', start: 0, end: 1 },
      { kind: 'text', start: 0, end: 1, quote: 'private quote' },
      { kind: 'source' }
    ]) {
      const location = { ...position, ...coordinates }
      expect(nativeSourceSelector(location, position.revisionId)).toMatchObject({ status: 'unavailable', reasonCode: expect.any(String) })
      expect(selectorFromParams(new URLSearchParams({ target: JSON.stringify(location) }))).toEqual({})
    }
  })
})
describe('legacy selector compatibility', () => {
  it('retains target, page, t, seg, quote, range, value and exact links', () => {
    const selector = { ownerId: 'old-segment', page: 2, pageEnd: 4, quote: '原文', prefix: '前', suffix: '后', start: 0, end: 5 }
    expect(selectorFromParams(new URLSearchParams({ target: JSON.stringify(selector) }))).toEqual(selector)
    expect(
      selectorFromParams(new URLSearchParams('page=2&pageEnd=4&seg=old-segment&quote=%E5%8E%9F%E6%96%87&start=0&end=5'))
    ).toMatchObject({ ownerId: 'old-segment', page: 2, pageEnd: 4, quote: '原文', start: 0, end: 5 })
    expect(selectorFromParams(new URLSearchParams('t=0,1.25'))).toEqual({ t: [0, 1.25] })
    expect(readSourceSelector({ value: 'page=7', exact: '原文' })).toEqual({ page: 7, quote: '原文' })
    expect(readSourceSelector(JSON.stringify({ value: 't=0,1.5', exact: '原文' }))).toEqual({ t: [0, 1.5], quote: '原文' })
    expect(selectorLocator({ t: [0, 1.5] })).toBe('t=0,1.5')
  })
  it('rejects malformed, nonfinite, reversed and orphan ranges', () => {
    for (const selector of [
      { page: 0 },
      { page: 2, pageEnd: 1 },
      { pageEnd: 2 },
      { start: 4, end: 3 },
      { t: [2, 1] },
      { t: [0, Infinity] }
    ]) {
      expect(SourceSelectorSchema.safeParse(selector).success).toBe(false)
      expect(readSourceSelector(selector)).toBeUndefined()
      expect(selectorLocator(selector as never)).toBeNull()
    }
    for (const query of ['t=', 't=,1', 't=0,', 't=0,1,2', 't=Infinity', 't=2,1', 'page=', 'page=2&pageEnd=1', 'start=3&end=2']) {
      expect(selectorFromParams(new URLSearchParams(query))).toEqual({})
    }
  })
  it('preserves quote and segment anchors when a legacy workbook value has no page/time key', () => {
    const value = 'sheet=Sheet1,rows=1-2'
    expect(readSourceSelector({ value, exact: 'quoted cell' })).toEqual({ quote: 'quoted cell' })
    expect(readSourceSelector(JSON.stringify({ value, ownerId: 'sheet-segment', quote: 'quoted cell' }))).toEqual({
      ownerId: 'sheet-segment',
      quote: 'quoted cell'
    })
  })
  it('keeps a valid workbook JSON target ahead of unrelated fallback query coordinates', () => {
    const target = { value: 'sheet=Budget,rows=10-12', ownerId: 'budget-segment', quote: 'selected cell' }
    expect(selectorFromParams(new URLSearchParams({ target: JSON.stringify(target), page: '3', t: '1,2' }))).toEqual({
      ownerId: 'budget-segment',
      quote: 'selected cell'
    })
  })
  it('does not truncate malformed legacy locator endpoints into a valid point', () => {
    for (const value of ['t=1,-2', 't=1,Infinity', 't=0,1,2', 'page=1.5']) {
      expect(readSourceSelector({ value, exact: 'legacy quote' })).toBeUndefined()
    }
  })
  it('retains valid empty and one-sided legacy JSON target precedence', () => {
    for (const selector of [{}, { start: 0 }, { end: 4 }]) {
      expect(selectorFromParams(new URLSearchParams({ target: JSON.stringify(selector), page: '3' }))).toEqual(selector)
    }
  })
  it('retains legacy fallback for malformed target JSON', () => {
    expect(selectorFromParams(new URLSearchParams({ target: '{broken', page: '3' }))).toEqual({ page: 3 })
  })
})
