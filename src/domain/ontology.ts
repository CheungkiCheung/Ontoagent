/**
 * The ontology is the product's durable asset. Physical source names stay in
 * `table` and `column`; the rest is the business-facing model the agent plans
 * against.
 */

export type JsonScalar = string | number | boolean | null

export type DataType =
  | 'string'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'date'
  | 'timestamp'
  | 'unknown'

export type PropertyRole = 'identifier' | 'dimension' | 'measure' | 'time'

export type EvidenceKind = 'schema' | 'profile' | 'glossary' | 'feedback' | 'eval'

export interface Evidence {
  kind: EvidenceKind
  source: string
  detail: string
}

export interface OntologyProperty {
  name: string
  column: string
  type: DataType
  role: PropertyRole
  label: string
  description?: string
  synonyms: string[]
  /** Low-cardinality values observed during profiling. Used to ground filters. */
  examples?: JsonScalar[]
  evidence: Evidence[]
}

export interface OntologyEntity {
  name: string
  table: string
  label: string
  description?: string
  primaryKey?: string
  properties: Record<string, OntologyProperty>
  synonyms: string[]
  evidence: Evidence[]
}

/**
 * A safe traversal edge. A many-to-one relation means one row of `from`
 * matches at most one row of `to`, so joining from -> to never multiplies the
 * metric's base rows. One-to-one relations are safe in both directions.
 */
export interface OntologyRelation {
  name: string
  label: string
  from: string
  to: string
  fromColumn: string
  toColumn: string
  cardinality: 'many-to-one' | 'one-to-one'
  synonyms: string[]
  evidence: Evidence[]
}

export type Aggregation = 'sum' | 'count' | 'count-distinct' | 'avg' | 'max' | 'min'

export interface MetricPredicate {
  field: FieldRef
  op: 'eq' | 'in'
  value: JsonScalar | JsonScalar[]
}

export interface OntologyMetric {
  name: string
  label: string
  description?: string
  entity: string
  agg: Aggregation
  /** Logical property of `entity`. Required unless agg is count. */
  property?: string
  where?: MetricPredicate[]
  synonyms: string[]
  unit?: string
  /** Multiplier applied after aggregation, for example 0.01 for cents. */
  scale?: number
  evidence: Evidence[]
}

export type FieldRef = `${string}.${string}`

export interface OntologyBody {
  sourceId: string
  entities: Record<string, OntologyEntity>
  relations: Record<string, OntologyRelation>
  metrics: Record<string, OntologyMetric>
}

export interface Ontology extends OntologyBody {
  version: string
  createdAt: string
  parent?: string
  reason?: string
}

export type DraftTarget =
  | { kind: 'entity'; name: string }
  | { kind: 'property'; entity: string; property: string }
  | { kind: 'metric'; name: string }

export interface DraftPatch {
  label?: string
  description?: string
  synonyms?: string[]
  agg?: Aggregation
  property?: string
}

export interface ResolvedField {
  ref: FieldRef
  entity: OntologyEntity
  property: OntologyProperty
}

export function fieldRef(entity: string, property: string): FieldRef {
  return `${entity}.${property}`
}

export function parseFieldRef(ref: string): { entity: string; property: string } | undefined {
  const dot = ref.indexOf('.')
  if (dot <= 0 || dot !== ref.lastIndexOf('.') || dot === ref.length - 1) return undefined
  return { entity: ref.slice(0, dot), property: ref.slice(dot + 1) }
}

export function resolveField(body: OntologyBody, ref: string): ResolvedField | undefined {
  const parsed = parseFieldRef(ref)
  if (!parsed) return undefined
  const entity = body.entities[parsed.entity]
  const property = entity?.properties[parsed.property]
  if (!entity || !property) return undefined
  return { ref: ref as FieldRef, entity, property }
}

export function toOntologyBody(ontology: Ontology): OntologyBody {
  return {
    sourceId: ontology.sourceId,
    entities: ontology.entities,
    relations: ontology.relations,
    metrics: ontology.metrics,
  }
}

export function cloneOntologyBody(body: OntologyBody): OntologyBody {
  return structuredClone(body)
}

/** Make a published ontology read-only at runtime as well as by convention. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return Object.freeze(value) as T
}

export function ontologySummary(body: OntologyBody): string {
  return `${Object.keys(body.entities).length} entities, ${Object.keys(body.relations).length} relations, ${Object.keys(body.metrics).length} metrics`
}
