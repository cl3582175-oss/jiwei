import Database from 'better-sqlite3'
import { closeSync, fstatSync, openSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

type Receipt = Readonly<{ path: string; dev: bigint; ino: bigint }>
const receipts = new WeakMap<Database.Database, Receipt>()

/**
 * The only receipt issuer. No existing-connection enrollment API is exposed.
 * Keep a descriptor to the file across SQLite open and compare both sides of that
 * open before attesting. Better-sqlite3 does not expose SQLite's native descriptor:
 * a hostile filesystem ABA wholly inside native open is not observable here.
 * This guards ordinary replacement/restore; it is not an OS filesystem sandbox.
 */
export function openKnowledgeConnection(filename: string, options: { readonly?: boolean } = {}): Database.Database {
  if (!isAbsolute(filename)) throw new Error('UNTRUSTED_VAULT')
  const fd = openSync(filename, options.readonly ? 'r' : 'a+', 0o600)
  let connection: Database.Database | undefined
  try {
    const before = fstatSync(fd, { bigint: true })
    const path = realpathSync(filename)
    const atPath = statSync(path, { bigint: true })
    if (!before.isFile() || before.dev !== atPath.dev || before.ino !== atPath.ino) throw new Error('UNTRUSTED_VAULT')
    connection = new Database(path, { readonly: options.readonly ?? false, fileMustExist: true })
    const after = statSync(filename, { bigint: true })
    if (realpathSync(filename) !== path || before.dev !== after.dev || before.ino !== after.ino) throw new Error('UNTRUSTED_VAULT')
    receipts.set(connection, Object.freeze({ path, dev: before.dev, ino: before.ino }))
    assertKnowledgeConnection(connection)
    return connection
  } catch (error) {
    connection?.close()
    throw error
  } finally {
    closeSync(fd)
  }
}

/** Returns only the attested canonical path; never upgrades an unattested connection. */
export function assertKnowledgeConnection(connection: Database.Database): string {
  try {
    const receipt = receipts.get(connection)
    if (!receipt || !connection.open) throw new Error('UNTRUSTED_VAULT')
    const main = (connection.pragma('database_list') as { name: string; file: string }[]).find((d) => d.name === 'main')?.file
    if (!main || realpathSync(main) !== receipt.path) throw new Error('UNTRUSTED_VAULT')
    const current = statSync(receipt.path, { bigint: true })
    if (current.dev !== receipt.dev || current.ino !== receipt.ino) throw new Error('UNTRUSTED_VAULT')
    return receipt.path
  } catch {
    throw new Error('UNTRUSTED_VAULT')
  }
}

/** Identifies the same opened database across the local read-only worker boundary. */
export function knowledgeConnectionIdentity(connection: Database.Database): Receipt {
  assertKnowledgeConnection(connection)
  return receipts.get(connection)!
}
