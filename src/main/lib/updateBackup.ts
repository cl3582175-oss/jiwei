import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { compareVersions, type UpgradeNotice } from '@shared/updates'

/** Keep SQLite's database and sidecars private until the complete snapshot is published. */
export async function writePrivateSnapshot(target: string, backup: (path: string) => Promise<unknown>): Promise<void> {
  const staging = await mkdtemp(join(dirname(target), '.snapshot-'))
  const partial = join(staging, 'snapshot.db')
  try {
    await writeFile(partial, '', { flag: 'wx', mode: 0o600 })
    await backup(partial)
    await chmod(partial, 0o600)
    await rename(partial, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function upgradeSnapshot(input: {
  from: string
  to: string
  directory: string
  now?: number
  backup(path: string): Promise<unknown>
}): Promise<UpgradeNotice | null> {
  try {
    if (compareVersions(input.to, input.from) <= 0) return null
  } catch {
    return null
  }
  const notice: UpgradeNotice = { from: input.from, to: input.to }
  const name = `pre-update-${String(input.now ?? Date.now()).padStart(16, '0')}-${input.from}-to-${input.to}.db`
  try {
    await mkdir(input.directory, { recursive: true, mode: 0o700 })
    await writePrivateSnapshot(join(input.directory, name), input.backup)
    notice.backupName = name
    const snapshots = (await readdir(input.directory))
      .filter((n) => /^pre-update-\d{16}-[0-9A-Za-z.+-]+\.db$/.test(n))
      .sort()
      .reverse()
    for (const old of snapshots.slice(2)) await rm(join(input.directory, old))
  } catch {
    notice.backupFailed = true
  }
  return notice
}
