import type { JsonScalar } from './ontology.ts'

export interface ColumnSnapshot {
  name: string
  declaredType: string
  nullable: boolean
  primaryKey?: boolean
  unique?: boolean
  references?: { table: string; column: string }
  distinctValues?: JsonScalar[]
}

export interface TableSnapshot {
  name: string
  columns: ColumnSnapshot[]
  rowCount?: number
  /** Physical column names of the declared primary key, including composite keys. */
  primaryKeyColumns?: string[]
}

export interface SourceSnapshot {
  sourceId: string
  dialect: 'sqlite'
  capturedAt: string
  tables: TableSnapshot[]
}

export interface QuerySource {
  run(sql: string, params: JsonScalar[]): Array<Record<string, JsonScalar>>
}
