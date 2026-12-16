import type { Context } from '@deepseek-ai/cordis'
import type { AskResult } from '../domain/agent.ts'
import type { CandidateRecord, EvalCase, EvalReport, OntologyMutation } from '../domain/evolution.ts'
import type { HoldoutRunRecord, LoadedHoldout } from '../domain/holdout.ts'
import type { DraftPatch, DraftTarget, Ontology, OntologyBody } from '../domain/ontology.ts'
import type { Planner } from '../domain/query.ts'

export interface PlannerInfo {
  label: string
  model?: string
  grounding?: string
  thinking?: string
}

export interface RecentAsk {
  at: string
  question: string
  status: 'answered' | 'needs-clarification' | 'error'
  code?: string
  latencyMs: number
  ontologyVersion?: string
}

export interface DevRun {
  at: string
  ontologyVersion: string
  report: EvalReport
}

export interface OnboardingDraft {
  createdAt: string
  notes: string[]
  body: OntologyBody
}

export interface WorkspaceCounts {
  entities: number
  relations: number
  metrics: number
  properties: number
}

export interface WorkspaceListing {
  id: string
  name: string
  sourceLabel: string
  createdAt: string
  isActive: boolean
  ontologyVersion: string | null
  counts: WorkspaceCounts | null
  hasDraft: boolean
  draftCreatedAt?: string
}

export type FailureStatus = 'needs-clarification' | 'error' | 'wrong-answer'

export interface FailureRecord {
  id: string
  question: string
  firstSeenAt: string
  lastSeenAt: string
  count: number
  status: FailureStatus
  code?: string
  ontologyVersion?: string
  lastCandidateId?: string
}

export interface FailureSuggestion {
  mutation: OntologyMutation
  summary: string
  evidence: string[]
}

export type FailureView = FailureRecord & { suggestion?: FailureSuggestion }

/**
 * One live Cordis application plus the UI-level state for one tenant
 * workspace. The Context owns services; this record only adds presentation
 * state that is not persisted yet.
 */
export interface PlatformRuntime {
  id: string
  name: string
  sourceLabel: string
  ctx: Context
  cases: EvalCase[]
  planner: Planner
  plannerInfo: PlannerInfo
  suggestions: string[]
  holdout?: LoadedHoldout
  recentAsks: RecentAsk[]
  lastDevRun: DevRun | null
  lastHoldoutRun: HoldoutRunRecord | null
  failures: FailureRecord[]
  draft: OnboardingDraft | null
}

export interface CreateSqliteWorkspaceInput {
  name: string
  fileName: string
  bytes: Buffer
}

export interface PlatformHost {
  current(): PlatformRuntime
  list(): Promise<WorkspaceListing[]>
  createFromSqlite(input: CreateSqliteWorkspaceInput): Promise<PlatformRuntime>
  activate(id: string): Promise<PlatformRuntime>
  publishDraft(): Promise<PlatformRuntime>
  updateDraft(target: DraftTarget, patch: DraftPatch): Promise<PlatformRuntime>
  addDevCase(input: unknown): Promise<PlatformRuntime>
  removeDevCase(id: string): Promise<PlatformRuntime>
  bindHoldout(input: unknown): Promise<PlatformRuntime>
  recordFailure(input: unknown): Promise<PlatformRuntime>
  dismissFailure(id: string): Promise<PlatformRuntime>
  proposeFailure(id: string): Promise<CandidateRecord>
  previewFailureSolution(id: string): Promise<AskResult>
  deleteWorkspace(id: string): Promise<PlatformRuntime>
}
