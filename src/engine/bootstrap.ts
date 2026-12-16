import type {
  Aggregation,
  DataType,
  Evidence,
  FieldRef,
  JsonScalar,
  MetricPredicate,
  OntologyBody,
  OntologyEntity,
  OntologyMetric,
  OntologyProperty,
  OntologyRelation,
  PropertyRole,
} from '../domain/ontology.ts'
import { resolveField } from '../domain/ontology.ts'
import type {
  ColumnSnapshot,
  SourceSnapshot,
  TableSnapshot,
} from '../domain/source.ts'

export interface EntityHint {
  label?: string
  description?: string
  synonyms?: string[]
}

export interface PropertyHint {
  label?: string
  description?: string
  synonyms?: string[]
  role?: PropertyRole
  examples?: JsonScalar[]
}

export interface RelationHint {
  label?: string
  synonyms?: string[]
}

export interface MetricHint {
  name: string
  label: string
  description?: string
  /** Source table name. */
  entity: string
  agg: Aggregation
  /** Source column name. Resolved to the logical property name. */
  property?: string
  where?: MetricPredicate[]
  synonyms?: string[]
  unit?: string
  scale?: number
}

/**
 * Customer-supplied names and reviewed metric definitions. The deterministic
 * profiler works without hints. Hints are the seam where document extraction
 * or an LLM can attach business vocabulary in a later phase.
 */
export interface OntologyHints {
  entities?: Record<string, EntityHint>
  properties?: Record<string, PropertyHint>
  relations?: Record<string, RelationHint>
  metrics?: MetricHint[]
}

export interface BootstrapResult {
  body: OntologyBody
  notes: string[]
}

export class BootstrapInputError extends Error {
  readonly code = 'INVALID_BOOTSTRAP_INPUT'

  constructor(message: string) {
    super(message)
    this.name = 'BootstrapInputError'
  }
}

const PROPERTY_ROLES: PropertyRole[] = ['identifier', 'dimension', 'measure', 'time']

export function normalizeDataType(declaredType: string): DataType {
  const upper = declaredType.toUpperCase()
  if (upper.includes('BOOL')) return 'boolean'
  if (upper.includes('DATE') && upper.includes('TIME')) return 'timestamp'
  if (upper === 'DATE' || upper.startsWith('DATE(')) return 'date'
  if (upper.includes('TIME')) return 'timestamp'
  if (upper.includes('INT')) return 'integer'
  if (/REAL|FLOA|DOUB|NUM|DEC/i.test(upper)) return 'number'
  if (/TEXT|CHAR|CLOB|STRING/i.test(upper)) return 'string'
  return 'unknown'
}

function humanize(name: string): string {
  return name
    .replace(/[_-]+/g, ' ')
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    .trim()
}

function camelCase(column: string): string {
  const parts = column.split('_').filter((part) => part.length > 0)
  let name = parts
    .map((part, index) => {
      if (index === 0) return part.charAt(0).toLowerCase() + part.slice(1)
      return part.charAt(0).toUpperCase() + part.slice(1)
    })
    .join('')
  if (!name) name = column
  return name.replaceAll('.', '_')
}

function looksLikeMeasure(column: string): boolean {
  return /amount|price|cost|total|quantity|qty|cents|revenue|sales/i.test(column)
}

function looksLikeTime(column: string): boolean {
  return /(^|_)(date|time)($|_)|_(at|date|time)$/i.test(column)
}

function uniqueName(preferred: string, used: Set<string>): string {
  if (!used.has(preferred)) {
    used.add(preferred)
    return preferred
  }
  let suffix = 2
  while (used.has(`${preferred}_${suffix}`)) suffix++
  const name = `${preferred}_${suffix}`
  used.add(name)
  return name
}

function schemaEvidence(snapshot: SourceSnapshot, detail: string): Evidence {
  return { kind: 'schema', source: snapshot.sourceId, detail }
}

function glossaryEvidence(detail: string): Evidence {
  return { kind: 'glossary', source: 'domain hints', detail }
}

function buildProperty(
  snapshot: SourceSnapshot,
  table: TableSnapshot,
  column: ColumnSnapshot,
  hint: PropertyHint | undefined,
): { property: OntologyProperty; notes: string[] } {
  const notes: string[] = []
  const type = normalizeDataType(column.declaredType)
  if (type === 'unknown') {
    notes.push(`${table.name}.${column.name} has an unrecognised declared type "${column.declaredType}".`)
  }
  if (hint?.role && !PROPERTY_ROLES.includes(hint.role)) {
    throw new BootstrapInputError(`Unknown role "${String(hint.role)}" for ${table.name}.${column.name}.`)
  }

  let role: PropertyRole
  if (hint?.role) role = hint.role
  else if (column.primaryKey || column.references) role = 'identifier'
  else if (type === 'date' || type === 'timestamp' || looksLikeTime(column.name)) role = 'time'
  else if (looksLikeMeasure(column.name) && (type === 'integer' || type === 'number')) role = 'measure'
  else role = 'dimension'

  const property: OntologyProperty = {
    name: camelCase(column.name),
    column: column.name,
    type,
    role,
    label: hint?.label ?? humanize(column.name),
    synonyms: hint?.synonyms ? [...hint.synonyms] : [],
    evidence: [schemaEvidence(snapshot, `column ${table.name}.${column.name}`)],
  }
  if (hint?.description) property.description = hint.description
  if (hint?.examples) property.examples = [...hint.examples]
  else if (column.distinctValues && column.distinctValues.length > 0) {
    property.examples = [...column.distinctValues]
  }
  if (hint) property.evidence.push(glossaryEvidence(`properties.${table.name}.${column.name}`))
  return { property, notes }
}

function resolveMetricProperty(
  entity: OntologyEntity,
  columnName: string,
  metric: MetricHint,
): string {
  const byColumn = Object.values(entity.properties).find((property) => property.column === columnName)
  if (byColumn) return byColumn.name
  if (entity.properties[columnName]) return columnName
  throw new BootstrapInputError(
    `Metric "${metric.name}" references ${metric.entity}.${columnName}, which does not exist.`,
  )
}

function buildHintMetrics(snapshot: SourceSnapshot, hints: MetricHint[], body: OntologyBody): void {
  for (const hint of hints) {
    const entity = Object.values(body.entities).find((candidate) => candidate.name === hint.entity)
      ?? body.entities[hint.entity]
    if (!entity) throw new BootstrapInputError(`Metric "${hint.name}" references unknown table ${hint.entity}.`)
    if (body.metrics[hint.name]) throw new BootstrapInputError(`Metric names must be unique: ${hint.name}`)

    const metric: OntologyMetric = {
      name: hint.name,
      label: hint.label,
      entity: entity.name,
      agg: hint.agg,
      synonyms: hint.synonyms ? [...hint.synonyms] : [],
      evidence: [glossaryEvidence(`metrics.${hint.name}`), schemaEvidence(snapshot, `table ${entity.table}`)],
    }
    if (hint.description) metric.description = hint.description
    if (hint.property) metric.property = resolveMetricProperty(entity, hint.property, hint)
    if (hint.where) metric.where = structuredClone(hint.where)
    if (hint.unit) metric.unit = hint.unit
    if (hint.scale !== undefined) metric.scale = hint.scale
    if (metric.agg !== 'count' && !metric.property) {
      throw new BootstrapInputError(`Metric "${metric.name}" needs a property for ${metric.agg}.`)
    }
    body.metrics[metric.name] = metric
  }
}

function autoMetrics(body: OntologyBody): void {
  for (const entity of Object.values(body.entities)) {
    body.metrics[`${entity.name}_count`] = {
      name: `${entity.name}_count`,
      label: `${entity.label} count`,
      description: `Number of ${entity.label} rows. Generated from the schema.`,
      entity: entity.name,
      agg: 'count',
      synonyms: [],
      evidence: [...entity.evidence],
    }
    for (const property of Object.values(entity.properties)) {
      if (property.role !== 'measure') continue
      if (property.type !== 'integer' && property.type !== 'number') continue
      const name = `${entity.name}_${property.name}_sum`
      const metric: OntologyMetric = {
        name,
        label: `${property.label} sum`,
        description: `Sum of ${property.label}. Generated from the schema.`,
        entity: entity.name,
        agg: 'sum',
        property: property.name,
        synonyms: [],
        evidence: [...property.evidence],
      }
      if (/cents$/i.test(property.column)) metric.scale = 0.01
      body.metrics[name] = metric
    }
  }
}

/**
 * Build a reviewable ontology body from a source snapshot. This function
 * performs no I/O and does not publish anything.
 */
export function bootstrapOntology(
  snapshot: SourceSnapshot,
  hints: OntologyHints = {},
): BootstrapResult {
  const notes: string[] = []
  const body: OntologyBody = {
    sourceId: snapshot.sourceId,
    entities: {},
    relations: {},
    metrics: {},
  }
  const entityNames = new Map<string, string>()
  const usedEntityNames = new Set<string>()
  for (const table of snapshot.tables) {
    entityNames.set(table.name, uniqueName(table.name.replaceAll('.', '_'), usedEntityNames))
  }

  for (const table of snapshot.tables) {
    const entityName = entityNames.get(table.name)!
    const entityHint = hints.entities?.[table.name]
    const primaryKeyColumns =
      table.primaryKeyColumns ?? table.columns.filter((column) => column.primaryKey).map((column) => column.name)
    const primaryKeyColumn = primaryKeyColumns.length === 1 ? primaryKeyColumns[0] : undefined
    const propertyNames = new Set<string>()

    const entity: OntologyEntity = {
      name: entityName,
      table: table.name,
      label: entityHint?.label ?? humanize(table.name),
      properties: {},
      synonyms: entityHint?.synonyms ? [...entityHint.synonyms] : [],
      evidence: [schemaEvidence(snapshot, `table ${table.name}`)],
    }
    if (entityHint?.description) entity.description = entityHint.description
    if (entityHint) entity.evidence.push(glossaryEvidence(`entities.${table.name}`))
    if (primaryKeyColumn) {
      const primaryKey = table.columns.find((column) => column.name === primaryKeyColumn)!
      const pk = buildProperty(snapshot, table, primaryKey, hints.properties?.[`${table.name}.${primaryKeyColumn}`])
      entity.primaryKey = pk.property.name
      notes.push(...pk.notes)
    } else if (primaryKeyColumns.length > 1) {
      notes.push(
        `Table ${table.name} has a composite primary key (${primaryKeyColumns.join(', ')}). This slice does not model composite row identities, so its foreign-key relations stay many-to-one.`,
      )
    } else {
      notes.push(`Table ${table.name} has no single-column primary key.`)
    }

    for (const column of table.columns) {
      const hint = hints.properties?.[`${table.name}.${column.name}`]
      const built = buildProperty(snapshot, table, column, hint)
      notes.push(...built.notes)
      const name = uniqueName(built.property.name, propertyNames)
      built.property.name = name
      entity.properties[name] = built.property
    }
    body.entities[entityName] = entity
  }

  const usedRelationNames = new Set<string>()
  for (const table of snapshot.tables) {
    const fromEntity = body.entities[entityNames.get(table.name)!]!
    for (const column of table.columns) {
      if (!column.references) continue
      const fromProperty = Object.values(fromEntity.properties).find((property) => property.column === column.name)
      const targetEntityName = entityNames.get(column.references.table)
      const targetEntity = targetEntityName ? body.entities[targetEntityName] : undefined
      const targetProperty = targetEntity
        ? Object.values(targetEntity.properties).find((property) => property.column === column.references!.column)
        : undefined
      if (!targetEntity || !targetProperty) {
        notes.push(
          `Foreign key ${table.name}.${column.name} references ${column.references.table}.${column.references.column}, which is not in the snapshot. The relation was skipped.`,
        )
        continue
      }
      if (!fromProperty) continue
      const hint = hints.relations?.[`${table.name}.${column.name}`]
      const relationName = uniqueName(
        `${fromEntity.name}_${targetEntity.name}${usedRelationNames.has(`${fromEntity.name}_${targetEntity.name}`) ? `_${fromProperty.name}` : ''}`,
        usedRelationNames,
      )
      const relation: OntologyRelation = {
        name: relationName,
        label: hint?.label ?? `${fromEntity.label}关联${targetEntity.label}`,
        from: fromEntity.name,
        to: targetEntity.name,
        fromColumn: fromProperty.name,
        toColumn: targetProperty.name,
        cardinality: column.primaryKey || column.unique ? 'one-to-one' : 'many-to-one',
        synonyms: hint?.synonyms ? [...hint.synonyms] : [],
        evidence: [
          schemaEvidence(snapshot, `foreign key ${table.name}.${column.name} -> ${column.references.table}.${column.references.column}`),
        ],
      }
      body.relations[relationName] = relation
    }
  }

  if (hints.metrics !== undefined) buildHintMetrics(snapshot, hints.metrics, body)
  else autoMetrics(body)

  for (const metric of Object.values(body.metrics)) {
    for (const constraint of metric.where ?? []) {
      const field = resolveField(body, constraint.field)
      if (!field) {
        throw new BootstrapInputError(
          `Metric "${metric.name}" has a filter on unknown field ${constraint.field}.`,
        )
      }
      if (constraint.op === 'in' && !Array.isArray(constraint.value)) {
        throw new BootstrapInputError(`Metric "${metric.name}" needs an array for an IN filter.`)
      }
    }
  }
  if (Object.keys(body.metrics).length === 0) {
    notes.push('No metrics were generated. Add reviewed metric hints before publishing.')
  }
  return { body, notes }
}
