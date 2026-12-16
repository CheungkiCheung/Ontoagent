import type { JsonScalar } from './ontology.ts'

export const HOLDOUT_SCORING_VERSION = 'holdout-v1'

/**
 * A holdout case is never used for prompt iteration. Answerable cases check
 * exact result rows; unanswerable cases check a grounded clarification.
 */
export interface HoldoutCase {
  id: string
  question: string
  category?: string
  difficulty?: string
  expected?: Array<Record<string, JsonScalar>>
  expectClarification?: boolean
  acceptableCodes?: string[]
}

export interface HoldoutSet {
  name: string
  version: string
  createdAt?: string
  description?: string
  cases: HoldoutCase[]
}

export interface LoadedHoldout {
  set: HoldoutSet
  sha256: string
}

export interface HoldoutCaseOutcome {
  id: string
  category: string
  difficulty?: string
  kind: 'rows' | 'clarification'
  passed: boolean
  reason?: string
}

export interface HoldoutBreakdown {
  total: number
  passed: number
}

export interface HoldoutSummary {
  total: number
  passed: number
  answerable: HoldoutBreakdown
  clarification: HoldoutBreakdown
  errors: number
  byCategory: Record<string, HoldoutBreakdown>
}

export interface HoldoutEvaluation {
  summary: HoldoutSummary
  outcomes: HoldoutCaseOutcome[]
  startedAt: string
  finishedAt: string
  durationMs: number
}

export interface HoldoutRunRecord extends HoldoutSummary {
  at: string
  ontologyVersion: string
  name: string
  version: string
  sha256: string
  scoringVersion: string
}
