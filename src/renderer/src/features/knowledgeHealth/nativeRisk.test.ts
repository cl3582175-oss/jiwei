import { expect, it } from 'vitest'
import type { HealthIssue } from '@shared/knowledgeHealth'
import type { CoverageInventory, SourceLocation, SourceSpanRef } from '@shared/ragCore'
import { projectNativeRisk, capabilitySummary, capabilityStatus } from './nativeRisk'
const ref = { vaultId: 'v', entityType: 'source' as const, entityId: 's' }
const revision = '019a0000-0000-7000-8000-000000000001'
const base = { precision: 'unit' as const, validationStatus: 'verified' as const, revisionId: revision }
const span = (location: SourceLocation, extra: Partial<SourceSpanRef> = {}): SourceSpanRef => ({
  rootRef: ref,
  revisionId: revision,
  sourceSnapshotHash: 'a'.repeat(64),
  unitId: revision,
  view: 'machine',
  location,
  ...extra
})
const issue = (id: string, location: SourceLocation | null, extra: Partial<HealthIssue> = {}): HealthIssue => ({
  id,
  ref,
  location,
  category: 'coverage',
  severity: 'warning',
  reasonCode: 'UNKNOWN',
  detectorVersion: 'v1',
  basis: 'detector',
  checkedAt: 1,
  reviewStatus: 'unreviewed',
  resolution: 'open',
  version: 0,
  ...extra
})
const inventory = (spans: SourceSpanRef[]): CoverageInventory => ({
  unit: 'page',
  basis: 'GENERATED_NATIVE',
  expected: { state: 'known', value: spans },
  represented: { spans: spans.slice(0, 1) },
  lexicalIndexed: { spans: [] },
  vectorIndexed: { spans: [] },
  unknown: { spans: spans.slice(1) },
  unavailable: { spans: [] },
  explicitlyExcluded: { spans: [] }
})
it('groups real page fragments and multiple issues into one unit while leaving unknown units unassessed', () => {
  const p1 = span({ ...base, kind: 'page', page: 1 })
  const p2 = span({ ...base, kind: 'page', page: 2 })
  const model = projectNativeRisk(
    ref,
    revision,
    [inventory([p1, p2, { ...p1, unitId: '019a0000-0000-7000-8000-000000000002' }])],
    [
      issue('a', p1.location),
      issue('b', { ...base, kind: 'page', page: 1, rects: [{ x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' }] })
    ]
  )
  expect(model.units).toHaveLength(2)
  expect(model.units[0].issues.map((i) => i.id)).toEqual(['a', 'b'])
  expect(model.units[1]).toMatchObject({ flags: ['expected', 'unknown'], issues: [], checkCompleteness: 'unknown' })
  expect(model.units[0].checkCompleteness).toBe('unknown')
})
it('does not associate wrong identity/revision, ambiguous representation, unverified, invalid or restricted positions', () => {
  const p1 = span({ ...base, kind: 'page', page: 1 })
  const invalid = span({ ...base, kind: 'page', page: 2, validationStatus: 'unverified' })
  const issues = [
    issue('foreign', p1.location, { ref: { ...ref, vaultId: 'elsewhere' } }),
    issue('old', { ...p1.location, revisionId: '019a0000-0000-7000-8000-000000000003' }),
    ...(['unverified', 'invalid', 'restricted'] as const).map((validationStatus) =>
      issue(validationStatus, { ...p1.location, validationStatus })
    ),
    issue('missing', null),
    issue('ambiguous', p1.location)
  ]
  const model = projectNativeRisk(ref, revision, [inventory([p1, invalid, { ...p1, view: 'corrected' }])], issues)
  expect(model.units.every((u) => u.issues.length === 0)).toBe(true)
  expect(model.unlocated).toEqual(issues)
  expect(model.rejectedSpans).toBeGreaterThan(0)
  expect(projectNativeRisk(ref, revision, [inventory([span(p1.location, { rootRef: { ...ref, vaultId: 'foreign' } })])], []).units).toEqual(
    []
  )
})
it('associates cells and time intervals without inventing missing units or merging distinct sheets/segments', () => {
  const cell = span({
    ...base,
    kind: 'sheet',
    sheetId: 's1',
    sheetName: 'Sheet',
    region: 'A1:B2',
    rowStart: 1,
    rowEnd: 2,
    columnStart: 1,
    columnEnd: 2
  })
  const time = span({ ...base, kind: 'media', startMs: 0, endMs: 1000 })
  const inv = inventory([cell, time])
  inv.unavailable = { spans: [cell], reasonCode: 'NO_READER' }
  inv.explicitlyExcluded = { spans: [time], reasonCode: 'USER_EXCLUDED' }
  const model = projectNativeRisk(
    ref,
    revision,
    [inv],
    [
      issue('cell', {
        ...cell.location,
        kind: 'sheet',
        sheetId: 's1',
        sheetName: 'Sheet',
        region: 'A1',
        rowStart: 1,
        rowEnd: 1,
        columnStart: 1,
        columnEnd: 1
      }),
      issue('time', { ...base, kind: 'media', startMs: 10, endMs: 50 })
    ]
  )
  expect(model.units).toHaveLength(2)
  expect(model.units[0].issues.map((i) => i.id)).toEqual(['cell'])
  expect(model.units[1].issues.map((i) => i.id)).toEqual(['time'])
  expect(model.units[0].flags).toContain('unavailable')
  expect(model.units[1].flags).toContain('explicitlyExcluded')
})
it('derives supported/partial/preview-only only from actual capabilities and leaves unattested facts unknown', () => {
  const supported = { status: 'supported' as const }
  const unavailable = { status: 'unavailable' as const, reasonCode: 'NO_PARSER' }
  const unknown = { status: 'unavailable' as const, reasonCode: 'CAPABILITY_NOT_MEASURED' }
  expect(capabilityStatus(unknown)).toBe('capUnknown')
  expect(capabilitySummary({ parse: supported, preview: supported, locate: supported, edit: supported })).toBe('capParseable')
  expect(
    capabilitySummary({
      parse: { status: 'partial', reasonCode: 'PARTIAL_FORMAT' },
      preview: supported,
      locate: unavailable,
      edit: unavailable
    })
  ).toBe('capPartial')
  expect(capabilitySummary({ parse: unavailable, preview: supported, locate: unavailable, edit: unavailable })).toBe('capPreviewOnly')
  expect(capabilitySummary({ parse: unknown, preview: supported, locate: unknown, edit: unknown })).toBe('capUnknown')
  expect(capabilitySummary({ parse: unavailable, preview: unavailable, locate: unavailable, edit: unavailable })).toBe('capUnavailable')
})
it('shows explicit unmeasured states and partial previews using the shared per-file classification', () => {
  const unknown = { status: 'unknown' as const, reasonCode: 'CAPABILITY_NOT_MEASURED' }
  const failed = { status: 'unavailable' as const, reasonCode: 'ENGINE_FAILED' }
  const preview = { status: 'partial' as const, reasonCode: 'SOME_PAGES_UNREADABLE' }
  expect(capabilityStatus(unknown)).toBe('capUnknown')
  expect(capabilityStatus(failed)).toBe('capUnavailable')
  expect(capabilitySummary({ parse: failed, preview, locate: unknown, edit: failed })).toBe('capPreviewOnly')
  expect(capabilitySummary({ parse: failed, preview: unknown, locate: failed, edit: failed })).toBe('capUnknown')
})
