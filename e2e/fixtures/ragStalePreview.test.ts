import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { parseXlsx } from '../../src/main/services/parsers/xlsx'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { formulaRelationWorkbook, stalePreviewLocation } from './ragStalePreview'
import { parsingUnitForNode } from '../../src/renderer/src/features/knowledgeHealth/parsingModel'

it('supplies real A1 body and D8 uncached formula coordinates without inventing formula text or a cached zero', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-stale-preview-original-')),
    file = join(directory, 'original.xlsx'),
    bytes = await formulaRelationWorkbook(),
    sourceHash = createHash('sha256').update(bytes).digest('hex'),
    rootRef = { vaultId: 'stale-preview-fixture', entityType: 'source' as const, entityId: 'workbook' },
    revisionId = uuidv7()
  try {
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o444 })
    const parsed = await parseXlsx(file, {
        nativeArtifact: true,
        tableStructure: true,
        sourceIRContext: { rootRef, snapshotHash: sourceHash, parserProfileId: uuidv7(), revisionId }
      }),
      cells = parsed.sourceIR!.nodes.filter((node) => node.cell)
    expect(cells.map((node) => node.cell!.address)).toEqual(['A1', 'D8'])
    const [body, formula] = cells
    expect(body.text).toBe('FORMULA_CONTEXT_BODY_A1: review the uncached formula at D8.')
    expect(body.nativeRefs[0]).toMatchObject({
      rootRef,
      sourceSnapshotHash: sourceHash,
      revisionId,
      location: { kind: 'sheet', sheetName: '关系核对', region: 'A1', rowStart: 1, columnStart: 1, validationStatus: 'verified' }
    })
    expect(formula.text).toBeNull()
    expect(formula.cell).toMatchObject({ address: 'D8', formula: 'SUM(B2,1)', cachedValue: null, display: null, cacheState: 'missing' })
    expect(formula.nativeRefs[0]).toMatchObject({
      rootRef,
      sourceSnapshotHash: sourceHash,
      revisionId,
      location: { kind: 'sheet', sheetName: '关系核对', region: 'D8', rowStart: 8, columnStart: 4, validationStatus: 'verified' }
    })
    expect(formula.nativeRefs[0].textRange).toBeUndefined()
    for (const node of [body, formula]) {
      const units = parsed.semanticUnits!,
        matches = units.filter((unit) => unit.orderedSpans.some((span) => span.unitId === node.id)),
        record = matches.find((unit) => unit.kind === 'record')!,
        navigation = matches.find((unit) => unit.projectionRole === 'navigation')!
      // The actual table producer emits the equally narrow navigation region
      // before its record. A native-cell click must select that record, while
      // the navigation unit remains available as a read-only explicit choice.
      expect(matches.indexOf(navigation)).toBeLessThan(matches.indexOf(record))
      expect(parsingUnitForNode(units, node.id)?.unitId).toBe(record.unitId)
      expect(parsingUnitForNode([navigation], node.id)).toBe(navigation)
    }
    expect(parsingUnitForNode(parsed.semanticUnits!, 'missing-native-unit')).toBeNull()
    const layout = createLogicalContentLayout(parsed.sourceIR!, parsed.semanticUnits!, revisionId)
    expect([...layout.nativeCellFieldsByRef.values()].find((item) => item.nativeRef.unitId === formula.id)?.cell).toMatchObject({
      formula: 'SUM(B2,1)',
      cachedValue: null,
      cacheState: 'missing'
    })
    expect(readFileSync(file).equals(bytes)).toBe(true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each(['other-owner', 'external-data', 'external-database', 'symlink-data'] as const)(
  'rejects %s before any Main helper can write',
  (fault) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'jiwei-stale-preview-owner-'))),
      other = realpathSync(mkdtempSync(join(tmpdir(), 'jiwei-stale-preview-other-'))),
      data = join(directory, 'data'),
      dataDir = fault === 'external-data' ? other : data
    try {
      if (fault === 'symlink-data') symlinkSync(other, data)
      else mkdirSync(data)
      writeFileSync(join(other, 'jiwei.db'), '')
      if (fault === 'external-database') symlinkSync(join(other, 'jiwei.db'), join(data, 'jiwei.db'))
      else if (fault !== 'symlink-data') writeFileSync(join(data, 'jiwei.db'), '')
      writeFileSync(join(directory, 'jiwei-config.json'), JSON.stringify({ dataDir, vaults: [{ id: 'isolated-vault', path: dataDir }] }))
      expect(() => stalePreviewLocation(directory, fault === 'other-owner' ? other : directory)).toThrow(
        'STALE_PREVIEW_ISOLATED_VAULT_REQUIRED'
      )
      expect(readFileSync(join(other, 'jiwei.db'), 'utf8')).toBe('')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  }
)

it('accepts only the actual owner with its regular isolated data and database paths', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'jiwei-stale-preview-location-'))),
    data = join(directory, 'data'),
    dbPath = join(data, 'jiwei.db')
  try {
    mkdirSync(data)
    writeFileSync(dbPath, '')
    writeFileSync(join(directory, 'jiwei-config.json'), JSON.stringify({ dataDir: data, vaults: [{ id: 'isolated-vault', path: data }] }))
    expect(stalePreviewLocation(directory, directory)).toEqual({ directory, dbPath, vaultId: 'isolated-vault' })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
