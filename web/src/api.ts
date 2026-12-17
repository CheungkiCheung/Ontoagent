import type {
  AskResult,
  AuditTimeline,
  CandidateRecord,
  DevRun,
  DraftPatch,
  DraftTarget,
  EvalCase,
  EvidenceBundle,
  FailureView,
  HoldoutRunRecord,
  MutationPayload,
  OnboardingDraft,
  PlatformOntologyResponse,
  PlatformState,
  SchemaHealth,
  VersionRow,
  OntologySummary,
} from './types.ts'

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, init)
  } catch {
    throw new ApiError(0, 'NETWORK', '无法连接到 OntoAgent 服务。确认 pnpm platform 仍在运行。')
  }
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    // A failed non-API response is handled below with its status code.
  }
  if (!response.ok) {
    const error = payload && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: { code?: string; message?: string } }).error
      : undefined
    throw new ApiError(
      response.status,
      error?.code ?? 'REQUEST_FAILED',
      error?.message ?? `请求失败（HTTP ${response.status}）`,
    )
  }
  return payload as T
}

function post<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export const api = {
  state: () => request<PlatformState>('/api/state'),
  evidenceBundle: () => request<EvidenceBundle>('/api/evidence'),
  audit: () => request<AuditTimeline>('/api/audit'),
  ontology: (version?: string) =>
    request<PlatformOntologyResponse>(
      version ? `/api/ontology?version=${encodeURIComponent(version)}` : '/api/ontology',
    ),
  ask: (question: string) => post<AskResult>('/api/ask', { question }),
  propose: (input: { mutation: MutationPayload; reason?: string; evidence?: string[] }) =>
    post<{ candidate: CandidateRecord }>('/api/evolution/propose', input),
  evaluate: (candidateId: string) =>
    post<{ candidate: CandidateRecord }>('/api/evolution/evaluate', { candidateId }),
  promote: (candidateId: string) =>
    post<{
      candidate: CandidateRecord
      ontology: OntologySummary
    }>('/api/evolution/promote', { candidateId }),
  rollback: (version: string, reason?: string) =>
    post<{ ontology: OntologySummary }>('/api/evolution/rollback', { version, reason }),
  runDevEval: () => post<{ run: DevRun }>('/api/evals/dev/run', {}),
  runHoldoutEval: () => post<{ run: HoldoutRunRecord }>('/api/evals/holdout/run', {}),
  bindHoldout: (dataBase64: string) =>
    post<{
      holdout: {
        configured: true
        name: string
        version: string
        caseCount: number
        sha256: string
      }
    }>('/api/evals/holdout/bind', { dataBase64 }),
  recordWrongAnswer: (question: string) =>
    post<{ failures: FailureView[] }>('/api/failures', { question }),
  dismissFailure: (failureId: string) =>
    post<{ failures: FailureView[] }>('/api/failures/dismiss', { failureId }),
  proposeFailure: (failureId: string) =>
    post<{ candidate: CandidateRecord }>('/api/failures/propose', { failureId }),
  previewFailureSolution: (failureId: string) =>
    post<{ preview: AskResult }>('/api/failures/preview', { failureId }),
  recertifySchema: (note: string) =>
    post<{ schemaHealth: SchemaHealth }>('/api/schema/recertify', { note }),
  redraftFromSource: () =>
    post<{ draft: OnboardingDraft | null; schemaHealth: SchemaHealth }>('/api/schema/redraft', {}),
  createWorkspace: (input: { name: string; fileName: string; dataBase64: string }) =>
    post<{
      workspace: { id: string; name: string; sourceLabel: string }
      hasDraft: boolean
    }>('/api/workspaces', input),
  activateWorkspace: (workspaceId: string) =>
    post<{ workspace: { id: string; name: string; sourceLabel: string } }>(
      '/api/workspaces/activate',
      { workspaceId },
    ),
  deleteWorkspace: (workspaceId: string) =>
    post<{ workspace: { id: string; name: string; sourceLabel: string } }>(
      '/api/workspaces/delete',
      { workspaceId },
    ),
  publishOnboarding: () => post<{ ontology: OntologySummary }>('/api/onboarding/publish', {}),
  editOnboardingDraft: (target: DraftTarget, patch: DraftPatch) =>
    post<{ draft: OnboardingDraft }>('/api/onboarding/draft', { target, patch }),
  addDevCase: (input: Omit<EvalCase, 'id'>) =>
    post<{ cases: EvalCase[] }>('/api/dev/cases', input),
  removeDevCase: (caseId: string) =>
    post<{ cases: EvalCase[] }>('/api/dev/cases/delete', { caseId }),
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
