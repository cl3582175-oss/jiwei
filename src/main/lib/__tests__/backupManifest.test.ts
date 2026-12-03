import { it, expect } from 'vitest'
import { parseBackupManifest, validateArchiveEntries } from '../backupManifest'
import type { BackupManifest } from '@shared/backup'
const manifest: BackupManifest = { format: 1, appVersion: '0.6.5', knowledgeVersion: 18, profileVersion: 0, profileLegacyVersion: 0, createdAt: Date.now(), device: 'test', vault: 'test', kind: 'manual', notes: 0, sources: 0, recordings: 0, assets: 0, totalSize: 100, includeProfile: false, encryptedRecordings: false, files: [{ path: 'jiwei.db', size: 100, sha256: 'a'.repeat(64) }] }
it('admits older versions and rejects newer versions and unsafe/missing/duplicate files', () => {
  expect(parseBackupManifest(manifest, 18, 2, 2)).toEqual(manifest)
  expect(() => parseBackupManifest(manifest, 17, 2, 2)).toThrow(/升级/)
  expect(() => parseBackupManifest({ ...manifest, files: [] }, 18, 2, 2)).toThrow(/不完整/)
  expect(() => parseBackupManifest({ ...manifest, files: [...manifest.files, { ...manifest.files[0], path: 'assets/../../escape' }] }, 18, 2, 2)).toThrow(/不安全/)
  expect(() => parseBackupManifest({ ...manifest, files: [...manifest.files, ...manifest.files] }, 18, 2, 2)).toThrow(/重复/)
})
it('accepts current and older profile migrations while rejecting future profile versions', () => {
  const withProfile: BackupManifest = {
    ...manifest,
    includeProfile: true,
    profileVersion: 2,
    profileLegacyVersion: 3,
    totalSize: 150,
    files: [...manifest.files, { path: 'profile/memory.db', size: 50, sha256: 'b'.repeat(64) }]
  }
  expect(parseBackupManifest(withProfile, 18, 2, 3)).toEqual(withProfile)
  const older = { ...withProfile, profileVersion: 1, profileLegacyVersion: 2 }
  expect(parseBackupManifest(older, 18, 2, 3)).toEqual(older)
  expect(() => parseBackupManifest({ ...withProfile, profileLegacyVersion: 4 }, 18, 2, 3)).toThrow(/升级/)
  expect(() => parseBackupManifest({ ...withProfile, profileVersion: 3 }, 18, 2, 3)).toThrow(/升级/)
})
it('requires exact archive membership and sizes', () => {
  const entries = [{ path: 'manifest.json', size: 500, offset: 512, directory: false }, { path: 'jiwei.db', size: 100, offset: 1536, directory: false }]
  expect(() => validateArchiveEntries(entries, manifest)).not.toThrow()
  expect(() => validateArchiveEntries(entries.slice(0, 1), manifest)).toThrow(/缺失/)
  expect(() => validateArchiveEntries([entries[0], { ...entries[1], size: 99 }], manifest)).toThrow(/损坏/)
})
it('retains format 1 for the new RAG schema and forbids profile bytes outside explicit membership', () => {
  const current = { ...manifest, knowledgeVersion: 45 }
  expect(parseBackupManifest(current, 45, 2, 3).format).toBe(1)
  expect(parseBackupManifest(manifest, 45, 2, 3).knowledgeVersion).toBe(18)
  expect(() => parseBackupManifest({ ...current, includeProfile: true }, 45, 2, 3)).toThrow()
  expect(() => parseBackupManifest({ ...current, totalSize: 150, files: [...current.files, { path: 'profile/memory.db', size: 50, sha256: 'b'.repeat(64) }] }, 45, 2, 3)).toThrow()
  expect(() => parseBackupManifest({ ...current, totalSize: 150, files: [...current.files, { path: 'profile/private.db', size: 50, sha256: 'b'.repeat(64) }] }, 45, 2, 3)).toThrow()
})
