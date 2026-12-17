import type { AskResult } from '../../src/domain/agent.ts'
import type { CandidateRecord, EvalCase, EvalReport, MetricDefinitionValue } from '../../src/domain/evolution.ts'
import type { HoldoutRunRecord } from '../../src/domain/holdout.ts'
import type { Aggregation, DraftPatch, DraftTarget, MetricPredicate, Ontology, OntologyBody } from '../../src/domain/ontology.ts'
import type {
  EvalHistoryEntry,
  EvalRunConfig,
  FailureStatus,
  FailureSuggestion,
  FailureView,
  OnboardingDraft,
  SchemaHealth,
  WorkspaceListing,
} from '../../src/platform/types.ts'
import type { EvidenceBundle } from '../../src/platform/evidence.ts'
import type { AuditCategory, AuditEvent, AuditTimeline, AuditTone } from '../../src/platform/audit.ts'

export type { AskResult, CandidateRecord, EvalCase, EvalReport, MetricDefinitionValue, Ontology }
export type { EvidenceBundle }
export type { AuditCategory, AuditEvent, AuditTimeline, AuditTone }
export type {
  Aggregation,
  DraftPatch,
  DraftTarget,
  HoldoutRunRecord,
  FailureStatus,
  FailureSuggestion,
  FailureView,
  EvalHistoryEntry,
  EvalRunConfig,
  SchemaHealth,
  MetricPredicate,
  OnboardingDraft,
  OntologyBody,
  WorkspaceListing,
}

export interface VersionMeta {
  version: string
  createdAt: string
  parent?: string
  reason?: string
}

export interface VersionRow extends VersionMeta {
  isActive: boolean
}

export interface OntologySummary extends VersionMeta {
  counts: { entities: number; relations: number; metrics: number; properties: number }
}

export interface PlannerInfo {
  label: string
  model?: string
  grounding?: string
  thinking?: string
  promptVersion?: string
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

export interface PlatformState {
  workspace: { id: string; name: string; sourceLabel: string }
  workspaces: WorkspaceListing[]
  planner: PlannerInfo
  ontology: OntologySummary | null
  versions: VersionRow[]
  candidates: CandidateRecord[]
  dev: { cases: EvalCase[]; lastRun: DevRun | null }
  holdout: {
    configured: boolean
    name?: string
    version?: string
    caseCount?: number
    sha256?: string
    lastRun?: HoldoutRunRecord | null
  }
  recentAsks: RecentAsk[]
  failures: FailureView[]
  evalHistory: EvalHistoryEntry[]
  schemaHealth: SchemaHealth
  suggestions: string[]
  onboarding: OnboardingDraft | null
}

export interface PlatformOntologyResponse {
  ontology: Ontology
  activeVersion: string | null
  versions: VersionRow[]
}

export interface AskSeed {
  question: string
  nonce: number
}

export type MutationPayload =
  | { type: 'add-metric-synonym'; metric: string; synonym: string }
  | { type: 'add-property-synonym'; entity: string; property: string; synonym: string }
  | { type: 'set-metric-definition'; metric: string; definition: MetricDefinitionValue }
