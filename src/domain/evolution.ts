import type { Aggregation, JsonScalar, MetricPredicate } from './ontology.ts'

/**
 * A typed change proposal. Every mutation kind must carry its own validation
 * and evaluation gate; planners never write SQL directly.
 */
export interface MetricDefinitionValue {
  agg: Aggregation
  property?: string
  where?: MetricPredicate[]
  scale?: number
  unit?: string
}

export type OntologyMutation =
  | { type: 'add-metric-synonym'; metric: string; synonym: string }
  | { type: 'add-property-synonym'; entity: string; property: string; synonym: string }
  | { type: 'set-metric-definition'; metric: string; definition: MetricDefinitionValue }

export interface EvalCase {
  id: string
  question: string
  /** Rows use field refs and metric names as column names. Omitted for clarification cases. */
  expected?: Array<Record<string, JsonScalar>>
  /** When true, a clarification is the expected outcome instead of an answer. */
  expectClarification?: boolean
  /** Optional allowed PlanningIssueCode values for an expected clarification. */
  acceptableCodes?: string[]
}

export interface EvalCaseResult {
  id: string
  passed: boolean
  detail?: string
}

export interface EvalSummary {
  total: number
  passed: number
}

export interface EvalReport extends EvalSummary {
  results: EvalCaseResult[]
}

export type CandidateState = 'proposed' | 'passed' | 'rejected' | 'promoted'

export interface CandidateRecord {
  id: string
  baseVersion: string
  mutation: OntologyMutation
  reason: string
  evidence: string[]
  createdAt: string
  state: CandidateState
  before?: EvalSummary
  after?: EvalSummary
  improvements: string[]
  regressions: string[]
  promotedVersion?: string
}

export interface LedgerEntry {
  at: string
  type: string
  [key: string]: unknown
}
