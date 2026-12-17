import type { OntologyBody } from '../domain/ontology.ts'
import type { SourceSnapshot } from '../domain/source.ts'
import { sha256, stableStringify } from './digest.ts'

/**
 * The structural half of a source snapshot. Row counts, example values and
 * capturedAt are deliberately excluded: data edits are not schema drift.
 */
export interface SchemaColumnShape {
  name: string
  declaredType: string
  nullable: boolean
  primaryKey?: true
  unique?: true
  references?: { table: string; column: string }
}

export interface SchemaTableShape {
  name: string
  columns: SchemaColumnShape[]
  primaryKeyColumns?: string[]
}

export interface SchemaShape {
  tables: SchemaTableShape[]
}

export function schemaShape(snapshot: SourceSnapshot): SchemaShape {
  return {
    tables: snapshot.tables
      .map((table) => ({
        name: table.name,
        ...(table.primaryKeyColumns?.length
          ? { primaryKeyColumns: [...table.primaryKeyColumns] }
          : {}),
        columns: table.columns.map((column) => ({
          name: column.name,
          declaredType: column.declaredType,
          nullable: column.nullable,
          ...(column.primaryKey ? { primaryKey: true as const } : {}),
          ...(column.unique ? { unique: true as const } : {}),
          ...(column.references
            ? { references: { table: column.references.table, column: column.references.column } }
            : {}),
        })),
      }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  }
}

export function schemaFingerprint(snapshot: SourceSnapshot): string {
  return sha256(stableStringify(schemaShape(snapshot)))
}

export interface SchemaDiff {
  addedTables: string[]
  removedTables: string[]
  changedTables: string[]
}

export function diffSchema(before: SchemaShape, after: SchemaShape): SchemaDiff {
  const previous = new Map(before.tables.map((table) => [table.name, table]))
  const current = new Map(after.tables.map((table) => [table.name, table]))
  return {
    addedTables: [...current.keys()].filter((name) => !previous.has(name)).sort(),
    removedTables: [...previous.keys()].filter((name) => !current.has(name)).sort(),
    changedTables: [...current.keys()]
      .filter((name) => previous.has(name) && stableStringify(previous.get(name)) !== stableStringify(current.get(name)))
      .sort(),
  }
}

/**
 * Compatibility of the reviewed semantic layer with a source shape. This is a
 * structural check, not a re-run of the evaluation gate: it is used before
 * letting a human re-certify a drifted source.
 */
export function ontologySchemaIssues(ontology: OntologyBody, shape: SchemaShape): string[] {
  const issues: string[] = []
  const tables = new Map(shape.tables.map((table) => [table.name, table]))
  const entityNames = new Set(Object.keys(ontology.entities))

  for (const entity of Object.values(ontology.entities)) {
    const table = tables.get(entity.table)
    if (!table) {
      issues.push(`实体 ${entity.name} 映射的表 ${entity.table} 不存在`)
      continue
    }
    const columns = new Set(table.columns.map((column) => column.name))
    for (const property of Object.values(entity.properties)) {
      if (!columns.has(property.column)) {
        issues.push(`字段 ${entity.name}.${property.name} 引用的列 ${entity.table}.${property.column} 不存在`)
      }
    }
    if (entity.primaryKey && !entity.properties[entity.primaryKey]) {
      issues.push(`实体 ${entity.name} 的主键属性 ${entity.primaryKey} 不存在`)
    }
  }

  for (const relation of Object.values(ontology.relations)) {
    for (const [side, entityName, propertyName] of [
      ['from', relation.from, relation.fromColumn],
      ['to', relation.to, relation.toColumn],
    ] as const) {
      if (!entityNames.has(entityName)) {
        issues.push(`关系 ${relation.name} 的 ${side} 实体 ${entityName} 不存在`)
      } else if (!ontology.entities[entityName]!.properties[propertyName]) {
        issues.push(`关系 ${relation.name} 的 ${side} 属性 ${entityName}.${propertyName} 不存在`)
      }
    }
  }

  for (const metric of Object.values(ontology.metrics)) {
    const entity = ontology.entities[metric.entity]
    if (!entity) {
      issues.push(`指标 ${metric.name} 的实体 ${metric.entity} 不存在`)
      continue
    }
    if (metric.agg !== 'count' && (!metric.property || !entity.properties[metric.property])) {
      issues.push(`指标 ${metric.name} 的字段 ${metric.entity}.${metric.property ?? '—'} 不存在`)
    }
    for (const filter of metric.where ?? []) {
      const separator = filter.field.indexOf('.')
      const entityName = separator === -1 ? filter.field : filter.field.slice(0, separator)
      const propertyName = separator === -1 ? '' : filter.field.slice(separator + 1)
      if (!entityNames.has(entityName) || !ontology.entities[entityName]!.properties[propertyName]) {
        issues.push(`指标 ${metric.name} 的过滤字段 ${filter.field} 不存在`)
      }
    }
  }

  return issues
}
