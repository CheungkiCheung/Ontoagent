import type {
  FieldRef,
  JsonScalar,
  OntologyBody,
  OntologyMetric,
  OntologyProperty,
} from '../domain/ontology.ts'
import { parseFieldRef, resolveField } from '../domain/ontology.ts'
import type { QueryFilter, QueryOrderBy, QueryPlan } from '../domain/query.ts'
import { MAX_QUERY_ROWS } from '../domain/query.ts'
import type { AnswerColumn } from '../domain/agent.ts'
import { reachableFrom, type SafeEdge } from './ontology-graph.ts'

export type SemanticErrorCode =
  | 'UNKNOWN_METRIC'
  | 'UNKNOWN_FIELD'
  | 'UNREACHABLE_FIELD'
  | 'MISSING_METRIC_PROPERTY'
  | 'NON_NUMERIC_MEASURE'
  | 'INVALID_LIMIT'
  | 'MISSING_ORDER_BY'
  | 'INVALID_ORDER_BY'
  | 'INVALID_FILTER'
  | 'CONFLICTING_FILTER'
  | 'INVALID_SCALE'
  | 'INVALID_AGGREGATION'

export class SemanticError extends Error {
  readonly code: SemanticErrorCode

  constructor(code: SemanticErrorCode, message: string) {
    super(message)
    this.name = 'SemanticError'
    this.code = code
  }
}

export interface CompiledQuery {
  sql: string
  params: JsonScalar[]
  columns: AnswerColumn[]
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function isNumericProperty(property: OntologyProperty): boolean {
  return property.type === 'integer' || property.type === 'number'
}

function fieldExpression(entityName: string, property: OntologyProperty): string {
  return `${quoteIdent(entityName)}.${quoteIdent(property.column)}`
}

function allowedValues(filter: { op: string; value: unknown }): Set<JsonScalar> | undefined {
  if (filter.op === 'eq') return new Set([filter.value as JsonScalar])
  if (filter.op === 'in' && Array.isArray(filter.value)) return new Set(filter.value as JsonScalar[])
  return undefined
}

function findConflict(
  left: { field: string; op: string; value: unknown },
  right: { field: string; op: string; value: unknown },
): boolean {
  if (left.field !== right.field) return false
  const a = allowedValues(left)
  const b = allowedValues(right)
  if (!a || !b) return false
  for (const value of a) if (b.has(value)) return false
  return true
}

function validateFilter(body: OntologyBody, filter: QueryFilter): void {
  const field = resolveField(body, filter.field)
  if (!field) throw new SemanticError('UNKNOWN_FIELD', `Unknown field in filter: ${filter.field}`)
  if (!['eq', 'in', 'gte', 'gt', 'lte', 'lt'].includes(filter.op)) {
    throw new SemanticError('INVALID_FILTER', `Unknown filter operator: ${String(filter.op)}`)
  }
  if (filter.op === 'in') {
    if (!Array.isArray(filter.value)) {
      throw new SemanticError('INVALID_FILTER', `The IN filter on ${filter.field} needs an array value.`)
    }
    if (
      filter.value.some(
        (value) => typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean',
      )
    ) {
      throw new SemanticError('INVALID_FILTER', `The IN filter on ${filter.field} only accepts scalar values.`)
    }
    return
  }
  if (Array.isArray(filter.value)) {
    throw new SemanticError('INVALID_FILTER', `The ${filter.op} filter on ${filter.field} needs a scalar value.`)
  }
  if (
    filter.value !== null &&
    typeof filter.value !== 'string' &&
    typeof filter.value !== 'number' &&
    typeof filter.value !== 'boolean'
  ) {
    throw new SemanticError('INVALID_FILTER', `The filter on ${filter.field} needs a scalar value.`)
  }
  if (filter.value === null && filter.op !== 'eq') {
    throw new SemanticError('INVALID_FILTER', `NULL is only valid with equality on ${filter.field}.`)
  }
}

function renderFilter(
  body: OntologyBody,
  filter: QueryFilter,
  params: JsonScalar[],
): string {
  const field = resolveField(body, filter.field)!
  const lhs = fieldExpression(field.entity.name, field.property)
  if (filter.op === 'eq') {
    if (filter.value === null) return `${lhs} IS NULL`
    params.push(filter.value as JsonScalar)
    return `${lhs} = ?`
  }
  if (filter.op === 'in') {
    const values = filter.value as JsonScalar[]
    if (values.length === 0) return '1 = 0'
    for (const value of values) params.push(value)
    return `${lhs} IN (${values.map(() => '?').join(', ')})`
  }
  params.push(filter.value as JsonScalar)
  const sqlOperator = { gte: '>=', gt: '>', lte: '<=', lt: '<' }[filter.op]
  return `${lhs} ${sqlOperator} ?`
}

function aggregationExpression(
  metric: OntologyMetric,
  body: OntologyBody,
): string {
  const entity = body.entities[metric.entity]
  if (!entity) throw new SemanticError('UNKNOWN_METRIC', `Metric ${metric.name} uses unknown entity ${metric.entity}.`)

  let expression: string
  if (metric.agg === 'count') {
    expression = 'COUNT(*)'
  } else {
    if (!metric.property) {
      throw new SemanticError('MISSING_METRIC_PROPERTY', `Metric ${metric.name} needs a property for ${metric.agg}.`)
    }
    const property = entity.properties[metric.property]
    if (!property) {
      throw new SemanticError('UNKNOWN_FIELD', `Metric ${metric.name} references unknown property ${metric.entity}.${metric.property}.`)
    }
    if (metric.agg === 'sum' || metric.agg === 'avg') {
      if (!isNumericProperty(property)) {
        throw new SemanticError('NON_NUMERIC_MEASURE', `Metric ${metric.name} runs ${metric.agg} on non-numeric ${metric.entity}.${property.name}.`)
      }
    }
    const column = fieldExpression(metric.entity, property)
    if (metric.agg === 'count-distinct') expression = `COUNT(DISTINCT ${column})`
    else expression = `${metric.agg.toUpperCase()}(${column})`
  }

  if (metric.scale !== undefined) {
    if (!Number.isFinite(metric.scale)) {
      throw new SemanticError('INVALID_SCALE', `Metric ${metric.name} has a non-finite scale.`)
    }
    if (metric.scale !== 1) expression = `(${expression} * ${String(metric.scale)})`
  }
  return expression
}

/**
 * Turn a typed plan into SQL. The LLM or planner never writes SQL. Every
 * identifier comes from the ontology and every filter value is a parameter.
 */
export function compileQuery(body: OntologyBody, plan: QueryPlan): CompiledQuery {
  const metric = body.metrics[plan.metric]
  if (!metric) throw new SemanticError('UNKNOWN_METRIC', `Unknown metric: ${plan.metric}`)
  if (!body.entities[metric.entity]) {
    throw new SemanticError('UNKNOWN_METRIC', `Metric ${metric.name} uses unknown entity ${metric.entity}.`)
  }

  const paths = reachableFrom(body, metric.entity)
  const ensureReachable = (ref: string): void => {
    const parsed = parseFieldRef(ref)
    if (!parsed) throw new SemanticError('UNKNOWN_FIELD', `Invalid field reference: ${ref}`)
    if (!paths.has(parsed.entity)) {
      throw new SemanticError(
        'UNREACHABLE_FIELD',
        `${ref} is not reachable from ${metric.entity} without multiplying rows. Define the metric on ${parsed.entity} or add a safe path.`,
      )
    }
  }

  const dimensions: FieldRef[] = []
  for (const ref of plan.dimensions ?? []) {
    const field = resolveField(body, ref)
    if (!field) throw new SemanticError('UNKNOWN_FIELD', `Unknown dimension: ${ref}`)
    ensureReachable(ref)
    if (!dimensions.includes(ref)) dimensions.push(ref)
  }

  const filters = plan.filters ?? []
  for (const filter of filters) {
    validateFilter(body, filter)
    ensureReachable(filter.field)
  }

  const metricWhere = (metric.where ?? []).map((constraint) => ({
    field: constraint.field as FieldRef,
    op: constraint.op,
    value: constraint.value,
  })) as QueryFilter[]
  for (const filter of metricWhere) {
    validateFilter(body, filter)
    ensureReachable(filter.field)
  }
  for (const userFilter of filters) {
    for (const bakedIn of metricWhere) {
      if (findConflict(userFilter, bakedIn)) {
        throw new SemanticError(
          'CONFLICTING_FILTER',
          `Filter ${userFilter.field} ${userFilter.op} ${JSON.stringify(userFilter.value)} conflicts with the definition of ${metric.name}.`,
        )
      }
    }
  }

  let limit: number | undefined
  if (plan.limit !== undefined) {
    if (!Number.isInteger(plan.limit) || plan.limit < 1 || plan.limit > MAX_QUERY_ROWS) {
      throw new SemanticError('INVALID_LIMIT', `The limit must be an integer from 1 to ${MAX_QUERY_ROWS}.`)
    }
    limit = plan.limit
  }

  const orderBy: QueryOrderBy | undefined = plan.orderBy
  if (orderBy) {
    if (orderBy.direction !== 'asc' && orderBy.direction !== 'desc') {
      throw new SemanticError('INVALID_ORDER_BY', `Invalid sort direction: ${String(orderBy.direction)}`)
    }
    if (orderBy.by !== 'metric') {
      const field = resolveField(body, orderBy.by)
      if (!field) throw new SemanticError('UNKNOWN_FIELD', `Unknown sort field: ${orderBy.by}`)
      ensureReachable(orderBy.by)
      if (!dimensions.includes(orderBy.by)) {
        throw new SemanticError('INVALID_ORDER_BY', `Sort field ${orderBy.by} must be one of the selected dimensions.`)
      }
    }
  }
  if (limit !== undefined && !orderBy) {
    throw new SemanticError('MISSING_ORDER_BY', 'A limited result needs an explicit order. An unordered LIMIT is not stable.')
  }

  const joins: SafeEdge[] = []
  const joined = new Set([metric.entity])
  const referenceOrder = [
    ...dimensions,
    ...metricWhere.map((filter) => filter.field),
    ...filters.map((filter) => filter.field),
  ]
  for (const ref of referenceOrder) {
    const parsed = parseFieldRef(ref)!
    for (const edge of paths.get(parsed.entity) ?? []) {
      if (joined.has(edge.to)) continue
      joins.push(edge)
      joined.add(edge.to)
    }
  }

  const params: JsonScalar[] = []
  const select: string[] = []
  for (const ref of dimensions) {
    const field = resolveField(body, ref)!
    select.push(`${fieldExpression(field.entity.name, field.property)} AS ${quoteIdent(ref)}`)
  }

  const metricExpression = aggregationExpression(metric, body)
  select.push(`${metricExpression} AS ${quoteIdent(metric.name)}`)

  const lines: string[] = []
  lines.push(`SELECT ${select.join(', ')}`)
  lines.push(`FROM ${quoteIdent(body.entities[metric.entity]!.table)} AS ${quoteIdent(metric.entity)}`)
  for (const edge of joins) {
    const fromProperty = body.entities[edge.from]!.properties[edge.fromColumn]
    const toProperty = body.entities[edge.to]!.properties[edge.toColumn]
    if (!fromProperty || !toProperty) {
      throw new SemanticError(
        'UNKNOWN_FIELD',
        `Relation ${edge.relation.name} references a missing property (${edge.from}.${edge.fromColumn} -> ${edge.to}.${edge.toColumn}).`,
      )
    }
    lines.push(
      `LEFT JOIN ${quoteIdent(body.entities[edge.to]!.table)} AS ${quoteIdent(edge.to)}` +
        ` ON ${quoteIdent(edge.from)}.${quoteIdent(fromProperty.column)} = ${quoteIdent(edge.to)}.${quoteIdent(toProperty.column)}`,
    )
  }

  const where: string[] = []
  for (const filter of [...metricWhere, ...filters]) {
    where.push(renderFilter(body, filter, params))
  }
  if (where.length > 0) lines.push(`WHERE ${where.join(' AND ')}`)

  if (dimensions.length > 0) {
    const expressions = dimensions.map((ref) => {
      const field = resolveField(body, ref)!
      return fieldExpression(field.entity.name, field.property)
    })
    lines.push(`GROUP BY ${expressions.join(', ')}`)
  }

  if (orderBy) {
    const direction = orderBy.direction.toUpperCase()
    lines.push(`ORDER BY ${quoteIdent(orderBy.by === 'metric' ? metric.name : orderBy.by)} ${direction}`)
  } else if (dimensions.length > 0) {
    lines.push(`ORDER BY ${dimensions.map((ref) => `${quoteIdent(ref)} ASC`).join(', ')}`)
  }
  if (limit !== undefined) {
    lines.push('LIMIT ?')
    params.push(limit)
  }

  const columns: AnswerColumn[] = dimensions.map((ref) => {
    const field = resolveField(body, ref)!
    return { ref, label: field.property.label, kind: 'dimension' as const }
  })
  columns.push({ ref: metric.name, label: metric.label, kind: 'metric' })

  return { sql: lines.join('\n'), params, columns }
}

export { quoteIdent }
