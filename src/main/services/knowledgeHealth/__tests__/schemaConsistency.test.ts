import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { is, getTableName } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import Database from 'better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import * as schema from '../../../db/knowledgeSchema'
import { payloadOwnership } from '../../../db/payloadOwnership'

interface SnapshotTable {
  columns: Record<string, { name: string; type: string; notNull: boolean; primaryKey: boolean }>
  indexes: Record<string, { name: string; columns: string[]; isUnique: boolean }>
  foreignKeys: Record<string, { tableTo: string; columnsFrom: string[]; columnsTo: string[]; onDelete: string; onUpdate: string }>
  compositePrimaryKeys: Record<string, { columns: string[] }>
}

describe('generated Drizzle storage consistency', () => {
  it('matches declared schema and latest snapshot to migrated columns, keys, FKs and indexes', () => {
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as { entries: { idx: number }[] }
    const number = String(journal.entries.at(-1)!.idx).padStart(4, '0')
    const snapshot = JSON.parse(readFileSync(`resources/migrations/meta/${number}_snapshot.json`, 'utf8')) as {
      tables: Record<string, SnapshotTable>
    }
    const tables = Object.values(schema).filter((v) => is(v, SQLiteTable))
    expect(tables.map(getTableName).sort()).toEqual(Object.keys(snapshot.tables).sort())
    const db = new Database(':memory:')
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    try {
      // Deliberately no application SHA registration: schema-only migration remains portable.
      migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
      for (const table of tables) {
        const config = getTableConfig(table),
          stored = snapshot.tables[config.name]
        const columns = config.columns
          .map((c) => ({ name: c.name, type: c.getSQLType(), notNull: c.notNull, primaryKey: c.primary }))
          .sort((a, b) => a.name.localeCompare(b.name))
        expect(columns, `${config.name}: schema/snapshot columns`).toEqual(
          Object.values(stored.columns)
            .map(({ name, type, notNull, primaryKey }) => ({ name, type, notNull, primaryKey }))
            .sort((a, b) => a.name.localeCompare(b.name))
        )
        const primary = new Set([
          ...Object.values(stored.columns)
            .filter((c) => c.primaryKey)
            .map((c) => c.name),
          ...Object.values(stored.compositePrimaryKeys).flatMap((k) => k.columns)
        ])
        const live = db.pragma(`table_xinfo(${config.name})`) as { name: string; type: string; notnull: number; pk: number }[]
        expect(
          live
            .map((c) => ({ name: c.name, type: c.type.toLowerCase(), notNull: !!c.notnull, primaryKey: !!c.pk }))
            .sort((a, b) => a.name.localeCompare(b.name)),
          `${config.name}: snapshot/SQL columns`
        ).toEqual(
          Object.values(stored.columns)
            .map((c) => ({ name: c.name, type: c.type, notNull: c.notNull, primaryKey: primary.has(c.name) }))
            .sort((a, b) => a.name.localeCompare(b.name))
        )
        const schemaFK = config.foreignKeys.map((f) => {
          const r = f.reference()
          return {
            tableTo: getTableName(r.foreignTable),
            columnsFrom: r.columns.map((c) => c.name),
            columnsTo: r.foreignColumns.map((c) => c.name),
            onDelete: f.onDelete ?? 'no action',
            onUpdate: f.onUpdate ?? 'no action'
          }
        })
        const snapshotFK = Object.values(stored.foreignKeys).map(({ tableTo, columnsFrom, columnsTo, onDelete, onUpdate }) => ({
          tableTo,
          columnsFrom,
          columnsTo,
          onDelete,
          onUpdate
        }))
        const order = (values: unknown[]) => values.map((v) => JSON.stringify(v)).sort()
        expect(order(schemaFK), `${config.name}: schema/snapshot FKs`).toEqual(order(snapshotFK))
        const pragmaFK = db.pragma(`foreign_key_list(${config.name})`) as {
          id: number
          seq: number
          table: string
          from: string
          to: string
          on_delete: string
          on_update: string
        }[]
        const grouped = new Map<number, typeof pragmaFK>()
        for (const f of pragmaFK) grouped.set(f.id, [...(grouped.get(f.id) ?? []), f])
        const liveFK = [...grouped.values()].map((rows) => {
          rows.sort((a, b) => a.seq - b.seq)
          return {
            tableTo: rows[0].table,
            columnsFrom: rows.map((r) => r.from),
            columnsTo: rows.map((r) => r.to),
            onDelete: rows[0].on_delete.toLowerCase(),
            onUpdate: rows[0].on_update.toLowerCase()
          }
        })
        expect(order(liveFK), `${config.name}: snapshot/SQL FKs`).toEqual(order(snapshotFK))
        const declaredIndexes = [
          ...config.indexes.map((i) => ({
            name: i.config.name,
            columns: i.config.columns.map((c) => ('name' in c ? c.name : null)),
            isUnique: i.config.unique
          })),
          // SQLite snapshots serialize column .unique() declarations as named
          // unique indexes too; retaining them strengthens the live comparison.
          ...config.columns
            .filter((column) => column.isUnique)
            .map((column) => ({
              name: column.uniqueName,
              columns: [column.name],
              isUnique: true
            }))
        ]
        expect(order(declaredIndexes), `${config.name}: schema/snapshot indexes`).toEqual(
          order(Object.values(stored.indexes).map(({ name, columns, isUnique }) => ({ name, columns, isUnique })))
        )
        const liveIndexes = db.pragma(`index_list(${config.name})`) as { name: string; unique: number }[]
        for (const index of Object.values(stored.indexes)) {
          expect(liveIndexes.find((i) => i.name === index.name)?.unique, index.name).toBe(Number(index.isUnique))
          expect(
            (db.pragma(`index_info(${index.name})`) as { name: string }[]).map((c) => c.name),
            index.name
          ).toEqual(index.columns)
        }
      }
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })
  it('has an ownership rule and both SQL write guards for every detachable reference', () => {
    const all = Object.values(schema)
      .filter((v) => is(v, SQLiteTable))
      .map(getTableConfig)
    const references = all
      .flatMap((t) => {
        const fields = t.foreignKeys
          .filter((f) => getTableName(f.reference().foreignTable) === 'derived_payloads')
          .flatMap((f) => f.reference().columns.map((c) => c.name))
        return fields.length ? [{ table: t.name, fields: fields.sort() }] : []
      })
      .sort((a, b) => a.table.localeCompare(b.table))
    expect(
      payloadOwnership
        .map((r) => ({ table: r.table, fields: r.references.map((f) => f.column).sort() }))
        .sort((a, b) => a.table.localeCompare(b.table))
    ).toEqual(references)
    const db = new Database(':memory:')
    try {
      db.loadExtension(getLoadablePath())
      migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
      // Verify the guards actually installed by every current migration, rather
      // than limiting the assertion to text from two historical SQL files.
      const installed = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as { name: string }[]).map((row) => row.name)
      )
      for (const rule of payloadOwnership) {
        // 0054 uses a singular owner guard and one combined immutable guard
        // that also prohibits replacing/reattaching its payload or its scope.
        const names =
          rule.table === 'draft_change_plans'
            ? ['draft_change_plan_payload_owner_insert', 'draft_change_plan_immutable', 'draft_change_plan_immutable']
            : [`${rule.table}_payload_owner_insert`, `${rule.table}_payload_owner_update`, `${rule.table}_payload_scope_immutable`]
        for (const name of names) expect(installed.has(name), name).toBe(true)
      }
    } finally {
      db.close()
    }
  })
})
