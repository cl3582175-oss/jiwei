import type Database from 'better-sqlite3'
import type { Settings } from '@shared/types'
import { readQuery } from '../db/readQuery'

/** Shared decoding preserves the existing fail-closed behavior for malformed
 * rows. Reading a privacy setting requires no app, theme or database singleton. */
export function parseStoredSettings(rows: { key: string; value: string }[]): Partial<Settings> {
  return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value)]))
}
export function readStoredSettings(connection: Database.Database): Partial<Settings> {
  return parseStoredSettings(readQuery(connection, 'SELECT key,value FROM settings').all() as { key: string; value: string }[])
}
