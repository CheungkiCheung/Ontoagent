import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type {
  ColumnSnapshot,
  QuerySource,
  SourceSnapshot,
  TableSnapshot,
} from '../domain/source.ts'
import type { JsonScalar } from '../domain/ontology.ts'

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

interface RawColumn {
  cid: number
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}

interface RawForeignKey {
  id: number
  seq: number
  table: string
  from: string
  to: string | null
}

interface RawIndex {
  seq: number
  name: string
  unique: number
  origin: string
  partial: number
}

interface RawIndexColumn {
  seqno: number
  cid: number
  name: string
}

/**
 * Read-only SQLite adapter. Profiling reads bounded distinct lists only for
 * small tables. The connection is read-only; compiled parameterised SQL from
 * the semantic compiler is the only caller of `run` in this application.
 */
export class SqliteSource implements QuerySource {
  readonly databasePath: string
  readonly sourceId: string
  private readonly db: DatabaseSync

  constructor(databasePath: string, sourceId?: string) {
    if (!existsSync(databasePath)) throw new Error(`SQLite database does not exist: ${databasePath}`)
    this.databasePath = databasePath
    this.sourceId = sourceId ?? `sqlite:${databasePath}`
    this.db = new DatabaseSync(databasePath, { readOnly: true })
  }

  run(sql: string, params: JsonScalar[]): Array<Record<string, JsonScalar>> {
    const statement = this.db.prepare(sql)
    const bound = params.map((value) => (typeof value === 'boolean' ? (value ? 1 : 0) : value))
    const rows = statement.all(...bound) as Array<Record<string, unknown>>
    return rows.map((row) => ({ ...row })) as Array<Record<string, JsonScalar>>
  }

  snapshot(): SourceSnapshot {
    const tableRows = this.db
      .prepare(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string; type: string }>

    const tables: Array<{
      name: string
      columns: RawColumn[]
      foreignKeys: RawForeignKey[]
    }> = []
    for (const tableRow of tableRows) {
      const columns = this.db
        .prepare(`PRAGMA table_info(${quoteIdent(tableRow.name)})`)
        .all() as unknown as RawColumn[]
      const foreignKeys = this.db
        .prepare(`PRAGMA foreign_key_list(${quoteIdent(tableRow.name)})`)
        .all() as unknown as RawForeignKey[]
      tables.push({ name: tableRow.name, columns, foreignKeys })
    }

    const primaryKeyByTable = new Map<string, string>()
    for (const table of tables) {
      const pkColumns = table.columns.filter((column) => column.pk > 0)
      if (pkColumns.length === 1) primaryKeyByTable.set(table.name, pkColumns[0]!.name)
    }

    const snapshots: TableSnapshot[] = []
    for (const table of tables) {
      let rowCount: number | undefined
      let distinctValues = new Map<string, JsonScalar[]>()
      try {
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table.name)}`)
          .get() as { n: number | bigint }
        rowCount = Number(countRow.n)
      } catch {
        rowCount = undefined
      }

      if (rowCount !== undefined && rowCount <= 100_000) {
        for (const column of table.columns) {
          const declared = column.type.toUpperCase()
          if (declared.includes('BLOB')) continue
          try {
            const rows = this.db
              .prepare(
                `SELECT DISTINCT ${quoteIdent(column.name)} AS value FROM ${quoteIdent(table.name)}` +
                  ` WHERE ${quoteIdent(column.name)} IS NOT NULL LIMIT 13`,
              )
              .all() as Array<{ value: JsonScalar }>
            if (rows.length > 0 && rows.length <= 12) {
              distinctValues.set(
                column.name,
                rows.map((row) => row.value),
              )
            }
          } catch {
            // Profiling is best-effort. A failed distinct read does not block the snapshot.
          }
        }
      }

      const primaryKeyColumns = table.columns.filter((column) => column.pk > 0).map((column) => column.name)
      const singlePrimaryKey = primaryKeyColumns.length === 1
      const columnSnapshots: ColumnSnapshot[] = table.columns.map((column) => {
        const snapshot: ColumnSnapshot = {
          name: column.name,
          declaredType: column.type,
          nullable: column.notnull === 0,
        }
        // A composite key is not a row identity for a single column. Marking
        // one of its columns as primary would wrongly expose reverse
        // one-to-one joins through a many-to-many table.
        if (singlePrimaryKey && column.pk > 0) snapshot.primaryKey = true
        const foreignKey = table.foreignKeys.find(
          (candidate) => candidate.seq === 0 && candidate.from === column.name,
        )
        if (foreignKey) {
          snapshot.references = {
            table: foreignKey.table,
            column: foreignKey.to ?? primaryKeyByTable.get(foreignKey.table) ?? '',
          }
        }
        const values = distinctValues.get(column.name)
        if (values) snapshot.distinctValues = values
        return snapshot
      })

      // Detect single-column unique indexes. Primary key columns are already marked.
      try {
        const indexes = this.db
          .prepare(`PRAGMA index_list(${quoteIdent(table.name)})`)
          .all() as unknown as RawIndex[]
        for (const index of indexes) {
          if (index.unique !== 1 || index.partial === 1) continue
          const indexColumns = this.db
            .prepare(`PRAGMA index_info(${quoteIdent(index.name)})`)
            .all() as unknown as RawIndexColumn[]
          if (indexColumns.length !== 1) continue
          const match = columnSnapshots.find((column) => column.name === indexColumns[0]!.name)
          if (match) match.unique = true
        }
      } catch {
        // Uniqueness is an optimisation for cardinality inference. Ignore a failed index read.
      }

      const tableSnapshot: TableSnapshot = { name: table.name, columns: columnSnapshots }
      if (rowCount !== undefined) tableSnapshot.rowCount = rowCount
      if (primaryKeyColumns.length > 0) tableSnapshot.primaryKeyColumns = primaryKeyColumns
      snapshots.push(tableSnapshot)
    }

    return {
      sourceId: this.sourceId,
      dialect: 'sqlite',
      capturedAt: new Date().toISOString(),
      tables: snapshots,
    }
  }

  close(): void {
    this.db.close()
  }
}
