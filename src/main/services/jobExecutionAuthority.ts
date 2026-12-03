import type Database from 'better-sqlite3'
import { StaleInputError } from './knowledgeHealth/staleInputError'

/** The queue's sole opaque attempt registry. This module has no storage/app imports. */
export interface JobExecutionLease {
  readonly jobId: string
}
type Owner = {
  connection: Database.Database
  vaultId: string
  ownerClass: 'single_input' | 'metadata'
  projectionCache?: true
  check(): void
}
const owners = new WeakMap<JobExecutionLease, Owner>()
export function bindJobExecution(lease: JobExecutionLease, owner: Owner): void {
  owners.set(lease, owner)
}
export function releaseJobExecution(lease: JobExecutionLease): void {
  owners.delete(lease)
}
export function assertJobExecution(
  lease: JobExecutionLease,
  connection: Database.Database,
  vaultId: string,
  ownerClass: Owner['ownerClass'] = 'single_input'
): void {
  const owner = owners.get(lease)
  if (!owner || owner.connection !== connection || owner.vaultId !== vaultId || owner.ownerClass !== ownerClass) throw new StaleInputError()
  owner.check()
}

export function jobAllowsProjectionCache(lease: JobExecutionLease, connection: Database.Database, vaultId: string): boolean {
  assertJobExecution(lease, connection, vaultId)
  return owners.get(lease)?.projectionCache === true
}
