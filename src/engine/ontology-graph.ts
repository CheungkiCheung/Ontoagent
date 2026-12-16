import type { FieldRef, OntologyBody, OntologyRelation } from '../domain/ontology.ts'
import { fieldRef } from '../domain/ontology.ts'

export interface SafeEdge {
  from: string
  to: string
  relation: OntologyRelation
  fromColumn: string
  toColumn: string
}

/**
 * Return only joins that cannot multiply the base entity's rows. A
 * many-to-one relation is safe from its child to its parent. A one-to-one
 * relation is safe in both directions.
 */
export function safeEdges(body: OntologyBody): SafeEdge[] {
  const edges: SafeEdge[] = []
  for (const relation of Object.values(body.relations)) {
    if (!body.entities[relation.from] || !body.entities[relation.to]) continue
    edges.push({
      from: relation.from,
      to: relation.to,
      relation,
      fromColumn: relation.fromColumn,
      toColumn: relation.toColumn,
    })
    if (relation.cardinality === 'one-to-one') {
      edges.push({
        from: relation.to,
        to: relation.from,
        relation,
        fromColumn: relation.toColumn,
        toColumn: relation.fromColumn,
      })
    }
  }
  return edges
}

/**
 * Breadth-first paths from `base`. The Map insertion order is the discovery
 * order; callers use it to pick a single preferred time field.
 */
export function reachableFrom(body: OntologyBody, base: string): Map<string, SafeEdge[]> {
  const paths = new Map<string, SafeEdge[]>()
  if (!body.entities[base]) return paths
  paths.set(base, [])
  const queue = [base]
  const edges = safeEdges(body)
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const edge of edges) {
      if (edge.from !== current || paths.has(edge.to)) continue
      paths.set(edge.to, [...paths.get(current)!, edge])
      queue.push(edge.to)
    }
  }
  return paths
}

/** The nearest time property reachable without row fan-out. */
export function preferredTimeField(body: OntologyBody, base: string): FieldRef | undefined {
  for (const entityName of reachableFrom(body, base).keys()) {
    const entity = body.entities[entityName]!
    for (const property of Object.values(entity.properties)) {
      if (property.role === 'time') return fieldRef(entity.name, property.name)
    }
  }
  return undefined
}
