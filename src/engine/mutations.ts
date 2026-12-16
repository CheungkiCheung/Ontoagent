import type { OntologyBody } from '../domain/ontology.ts'
import { cloneOntologyBody } from '../domain/ontology.ts'
import type { OntologyMutation } from '../domain/evolution.ts'
import { SemanticError, compileQuery } from './semantic-compiler.ts'

const AGGREGATIONS = new Set(['sum', 'count', 'count-distinct', 'avg', 'max', 'min'])

export class OntologyMutationError extends Error {
  readonly code = 'INVALID_MUTATION'

  constructor(message: string) {
    super(message)
    this.name = 'OntologyMutationError'
  }
}

/**
 * Apply one typed mutation without mutating the input body. Applying an
 * already-applied synonym is a no-op, so retries converge on the same body.
 */
export function applyMutation(body: OntologyBody, mutation: OntologyMutation): OntologyBody {
  const next = cloneOntologyBody(body)
  if (mutation.type === 'set-metric-definition') {
    const metric = next.metrics[mutation.metric]
    if (!metric) throw new OntologyMutationError(`Unknown metric: ${mutation.metric}`)
    const definition = mutation.definition
    if (!AGGREGATIONS.has(definition.agg)) {
      throw new OntologyMutationError(`Unsupported aggregation: ${String(definition.agg)}`)
    }
    if (definition.where !== undefined && !Array.isArray(definition.where)) {
      throw new OntologyMutationError('Metric where must be an array.')
    }
    if (definition.scale !== undefined && !Number.isFinite(definition.scale)) {
      throw new OntologyMutationError('Metric scale must be a finite number.')
    }
    metric.agg = definition.agg
    if (definition.agg === 'count' || !definition.property) delete metric.property
    else metric.property = definition.property
    if (definition.where && definition.where.length > 0) {
      metric.where = definition.where.map((filter) => ({
        field: filter.field,
        op: filter.op,
        value: Array.isArray(filter.value) ? [...filter.value] : filter.value,
      }))
    } else {
      delete metric.where
    }
    if (definition.scale === undefined) delete metric.scale
    else metric.scale = definition.scale
    if (definition.unit === undefined || definition.unit.trim() === '') delete metric.unit
    else metric.unit = definition.unit.trim()
    try {
      compileQuery(next, { metric: mutation.metric })
    } catch (error) {
      if (error instanceof SemanticError) {
        throw new OntologyMutationError(`${error.code}: ${error.message}`)
      }
      throw error
    }
    return next
  }

  const synonym = mutation.synonym.trim()
  if (!synonym) throw new OntologyMutationError('A synonym must not be empty.')

  if (mutation.type === 'add-metric-synonym') {
    const metric = next.metrics[mutation.metric]
    if (!metric) throw new OntologyMutationError(`Unknown metric: ${mutation.metric}`)
    if (!metric.synonyms.includes(synonym)) metric.synonyms.push(synonym)
    return next
  }

  if (mutation.type === 'add-property-synonym') {
    const entity = next.entities[mutation.entity]
    const property = entity?.properties[mutation.property]
    if (!property) {
      throw new OntologyMutationError(`Unknown property: ${mutation.entity}.${mutation.property}`)
    }
    if (!property.synonyms.includes(synonym)) property.synonyms.push(synonym)
    return next
  }

  throw new OntologyMutationError(`Unknown mutation type: ${(mutation as { type?: string }).type}`)
}
