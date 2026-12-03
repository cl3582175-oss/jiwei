import JSZip from 'jszip'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { CandidateBuild } from '../../src/shared/knowledgeHealth'

export const formulaRelationBody = 'FORMULA_CONTEXT_BODY_A1: review the uncached formula at D8.',
  formulaRelationFormula = 'SUM(B2,1)',
  formulaRelationSheet = '关系核对'

/** Original OOXML bytes only; the application must import, parse and index them. */
export async function formulaRelationWorkbook() {
  const zip = new JSZip(),
    spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="book" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="${formulaRelationSheet}" sheetId="1" r:id="sheet"/></sheets></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="sheet" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet xmlns="${spreadsheet}"><dimension ref="A1:D8"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${formulaRelationBody}</t></is></c></row><row r="8"><c r="D8"><f>${formulaRelationFormula}</f></c></row></sheetData></worksheet>`
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

export function stalePreviewLocation(directory: string, ownerDirectory: string) {
  const owned = realpathSync(directory)
  if (realpathSync(ownerDirectory) !== owned) throw new Error('STALE_PREVIEW_ISOLATED_VAULT_REQUIRED')
  const config = JSON.parse(readFileSync(join(owned, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    data = realpathSync(config.dataDir),
    dbPath = realpathSync(join(data, 'jiwei.db')),
    vault = config.vaults.find((entry) => entry.path === config.dataDir)
  if (!vault || data !== join(owned, 'data') || dbPath !== join(data, 'jiwei.db')) throw new Error('STALE_PREVIEW_ISOLATED_VAULT_REQUIRED')
  return { directory: owned, dbPath, vaultId: vault.id }
}

/** Read live WAL through attested readonly connections. The common originals /
 * active-index observation uses the existing table-history reader. */
export async function inspectNativeCorrectionPreview(directory: string, sourceId: string) {
  const { app } = await import('electron'),
    location = stalePreviewLocation(directory, app.getPath('userData')),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { inspectTableHistoryEvidence } = await import('./knowledgeHealthTableHistoryEvidence'),
    db = openKnowledgeConnection(location.dbPath, { readonly: true })
  try {
    const changesBefore = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
      previews = db
        .prepare(
          `SELECT p.preview_id previewToken,p.draft_id draftId,p.base_revision_id baseRevisionId,p.edit_sequence editSequence,
          p.revision_id revisionId,p.candidate_manifest_id candidateManifestId,c.consumed_at consumedAt,c.expires_at expiresAt
          FROM draft_change_plans p JOIN change_previews c ON c.id=p.preview_id
          JOIN representation_revisions r ON r.id=p.base_revision_id
          WHERE r.root_type='source' AND r.root_id=? ORDER BY c.created_at,c.id`
        )
        .all(sourceId) as {
        previewToken: string
        draftId: string
        baseRevisionId: string
        editSequence: number
        revisionId: string
        candidateManifestId: string
        consumedAt: number | null
        expiresAt: number
      }[],
      confirmations = db
        .prepare(
          `SELECT c.preview_id previewToken,c.job_id jobId,c.receipt FROM draft_change_confirmations c
          JOIN draft_change_plans p ON p.preview_id=c.preview_id JOIN representation_revisions r ON r.id=p.base_revision_id
          WHERE r.root_type='source' AND r.root_id=? ORDER BY c.created_at,c.id`
        )
        .all(sourceId) as { previewToken: string; jobId: string; receipt: string }[],
      jobs = db.prepare("SELECT id,status,error FROM jobs WHERE kind='health.correction' ORDER BY created_at,id").all() as {
        id: string
        status: string
        error: string | null
      }[],
      candidates = db
        .prepare(
          `SELECT m.id,m.state,m.purpose FROM index_manifests m JOIN draft_change_plans p ON p.candidate_manifest_id=m.id
          JOIN representation_revisions r ON r.id=p.base_revision_id WHERE r.root_type='source' AND r.root_id=? ORDER BY m.id`
        )
        .all(sourceId) as { id: string; state: string; purpose: string }[],
      epochs = db
        .prepare(
          `SELECT e.id,e.profile_id profileId,e.state,e.reason_code reasonCode FROM processing_recipe_selection s
          JOIN processing_recipes r ON r.id=s.recipe_id
          JOIN embedding_compatibility_epochs e ON e.profile_id=json_extract(r.config,'$.embeddingProfileId')
          WHERE s.selector='table-projection-v1' ORDER BY e.epoch,e.id`
        )
        .all() as { id: string; profileId: string; state: string; reasonCode: string }[],
      originals = inspectTableHistoryEvidence(location.dbPath, sourceId),
      changesAfter = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
    if (changesAfter !== changesBefore) throw new Error('STALE_PREVIEW_READER_WROTE')
    return {
      readonly: db.readonly,
      totalChanges: { before: changesBefore, after: changesAfter },
      vaultId: location.vaultId,
      originals,
      previews,
      confirmations: confirmations.map((item) => ({ ...item, receipt: JSON.parse(item.receipt) as CandidateBuild })),
      jobs,
      candidates,
      epochs
    }
  } finally {
    db.close()
  }
}

/** Revoke the actual currently verified space selected by this real, unconsumed
 * table preview. Never write a preview response, ready job, IR or verified epoch. */
export async function invalidateNativeCorrectionPreview(directory: string, sourceId: string, previewToken: string) {
  const { app } = await import('electron'),
    location = stalePreviewLocation(directory, app.getPath('userData')),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { assertEmbeddingSpace, invalidateEmbeddingSpace } = await import('../../src/main/services/ai/embeddingProfile'),
    { EmbeddingProfileSchema } = await import('../../src/shared/ragCore'),
    db = openKnowledgeConnection(location.dbPath)
  try {
    return db
      .transaction(() => {
        const selected = db
          .prepare(
            `SELECT profile.profile,e.id epochId,e.state,e.reason_code reasonCode FROM draft_change_plans d
          JOIN change_previews c ON c.id=d.preview_id JOIN representation_revisions r ON r.id=d.base_revision_id
          JOIN processing_recipe_selection s ON s.recipe_id=r.recipe_id AND s.selector='table-projection-v1'
          JOIN processing_recipes recipe ON recipe.id=s.recipe_id
          JOIN embedding_profiles profile ON profile.id=json_extract(recipe.config,'$.embeddingProfileId')
          JOIN embedding_compatibility_epochs e ON e.profile_id=profile.id
          WHERE d.preview_id=? AND r.root_type='source' AND r.root_id=? AND d.availability='available'
          AND c.action='draft_change' AND c.availability='available' AND c.consumed_at IS NULL AND c.expires_at>?
          AND e.id=(SELECT id FROM embedding_compatibility_epochs WHERE profile_id=profile.id ORDER BY epoch DESC LIMIT 1)`
          )
          .get(previewToken, sourceId, Date.now()) as { profile: string; epochId: string; state: string; reasonCode: string } | undefined
        if (!selected) throw new Error('STALE_PREVIEW_ACTUAL_UNCONSUMED_TABLE_PREVIEW_REQUIRED')
        const profile = EmbeddingProfileSchema.parse(JSON.parse(selected.profile)),
          space = { profile, epochId: selected.epochId },
          before = { state: selected.state, reasonCode: selected.reasonCode },
          changesBefore = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
        assertEmbeddingSpace(db, space)
        invalidateEmbeddingSpace(db, space)
        const after = db
            .prepare('SELECT state,reason_code reasonCode FROM embedding_compatibility_epochs WHERE id=?')
            .get(space.epochId) as {
            state: string
            reasonCode: string
          },
          changesAfter = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
        if (after.state !== 'drifted' || after.reasonCode !== 'OBSERVED_SPACE_DRIFT' || changesAfter - changesBefore !== 1)
          throw new Error('STALE_PREVIEW_REAL_INVALIDATION_REQUIRED')
        return { previewToken, profileId: profile.id, epochId: space.epochId, before, after, changedRows: changesAfter - changesBefore }
      })
      .immediate()
  } finally {
    db.close()
  }
}
