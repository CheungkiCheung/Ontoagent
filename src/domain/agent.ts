import type { FieldRef, JsonScalar } from './ontology.ts'
import type { QueryPlan } from './query.ts'

export interface AnswerColumn {
  ref: string
  label: string
  kind: 'dimension' | 'metric'
}

export interface AskAnswered {
  status: 'answered'
  question: string
  ontologyVersion: string
  plan: QueryPlan
  sql: string
  params: JsonScalar[]
  columns: AnswerColumn[]
  rows: Array<Record<string, JsonScalar>>
  latencyMs: number
}

export interface AskNeedsClarification {
  status: 'needs-clarification'
  question: string
  code: string
  message: string
  hint?: string
  latencyMs: number
}

export interface AskFailed {
  status: 'error'
  question: string
  code: string
  message: string
  latencyMs: number
}

export type AskResult = AskAnswered | AskNeedsClarification | AskFailed

export type DimensionOrMetricRef = FieldRef | 'metric'
