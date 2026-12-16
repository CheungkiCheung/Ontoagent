import type { FieldRef, JsonScalar, OntologyBody } from './ontology.ts'

export const MAX_QUERY_ROWS = 1000

export type QueryFilterOperator = 'eq' | 'in' | 'gte' | 'gt' | 'lte' | 'lt'

export interface QueryFilter {
  field: FieldRef
  op: QueryFilterOperator
  value: JsonScalar | JsonScalar[]
}

export type QueryOrderBy =
  | { by: 'metric'; direction: 'asc' | 'desc' }
  | { by: FieldRef; direction: 'asc' | 'desc' }

export interface QueryPlan {
  metric: string
  dimensions?: FieldRef[]
  filters?: QueryFilter[]
  orderBy?: QueryOrderBy
  limit?: number
}

export type PlanningIssueCode =
  | 'NO_METRIC'
  | 'AMBIGUOUS_METRIC'
  | 'AMBIGUOUS_FILTER'
  | 'UNREACHABLE_FIELD'
  | 'UNSUPPORTED_TIME'
  | 'INVALID_LIMIT'
  | 'INVALID_QUESTION'

export interface PlanningIssue {
  code: PlanningIssueCode
  message: string
  hint?: string
}

export type PlanResult =
  | { ok: true; plan: QueryPlan }
  | { ok: false; issue: PlanningIssue }

export interface PlannerRequest {
  question: string
  ontology: OntologyBody
  /** ISO timestamp used to resolve relative time phrases. */
  now: string
}

export interface Planner {
  plan(request: PlannerRequest): PlanResult | Promise<PlanResult>
}
