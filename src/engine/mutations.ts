import type { OntologyBody } from '../domain/ontology.ts'
import { cloneOntologyBody } from '../domain/ontology.ts'
import type { OntologyMutation } from '../domain/evolution.ts'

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
