import { Context, Service } from '@deepseek-ai/cordis'
import { performance } from 'node:perf_hooks'
import { SqliteSource } from '../adapters/sqlite-source.ts'
import type { AskResult } from '../domain/agent.ts'
import type {
  CandidateRecord,
  EvalCase,
  EvalReport,
  OntologyMutation,
} from '../domain/evolution.ts'
import type { Ontology, OntologyBody } from '../domain/ontology.ts'
import { deepFreeze, toOntologyBody } from '../domain/ontology.ts'
import type { Planner, PlanResult } from '../domain/query.ts'
import { runEval } from '../engine/evaluate.ts'
import { stableStringify, sha256 } from '../engine/digest.ts'
import { LexicalPlanner } from '../engine/lexical-planner.ts'
import { applyMutation } from '../engine/mutations.ts'
import { compileQuery, SemanticError } from '../engine/semantic-compiler.ts'
import { FileWorkspace } from '../engine/workspace.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    ontology: OntologyService
    source: SqliteSourceService
    agent: DataAgentService
    evolution: EvolutionService
  }

  interface Events {
    'ontology/published'(ontology: Ontology, reason: string): void
    'ontology/activated'(ontology: Ontology, reason: string): void
    'evolution/promoted'(candidate: CandidateRecord, ontology: Ontology): void
  }
}

function latestVersionName(versions: string[]): string {
  const highest = versions
    .map((version) => Number(version.slice(1)))
    .filter((value) => Number.isInteger(value))
    .reduce((maximum, value) => Math.max(maximum, value), 0)
  return `v${highest + 1}`
}

function cloneRecord(record: CandidateRecord): CandidateRecord {
  return structuredClone(record)
}

export interface OntologyServiceConfig {
  workspaceDir: string
}

/**
 * Versioned ontology registry. Publishing writes an immutable version file and
 * a small state pointer before it switches the in-memory current version.
 */
export class OntologyService extends Service {
  private readonly workspace: FileWorkspace
  private readonly cache = new Map<string, Ontology>()
  private _current: Ontology | undefined

  constructor(ctx: Context, config: OntologyServiceConfig) {
    super(ctx, 'ontology')
    this.workspace = new FileWorkspace(config.workspaceDir)
    this._current = this.workspace.loadActive()
    if (this._current) {
      deepFreeze(this._current)
      this.cache.set(this._current.version, this._current)
    }
  }

  get workspaceDir(): string {
    return this.workspace.root
  }

  get current(): Ontology | undefined {
    return this._current
  }

  requireCurrent(): Ontology {
    if (!this._current) throw new Error('No ontology has been published. Bootstrap one first.')
    return this._current
  }

  publish(
    body: OntologyBody,
    options: { reason?: string; parent?: string } = {},
  ): Ontology {
    const current = this._current
    const bodyFingerprint = stableStringify(body)
    if (current && stableStringify(toOntologyBody(current)) === bodyFingerprint) return current

    const version = latestVersionName(this.workspace.listVersions())
    const ontology: Ontology = deepFreeze({
      ...structuredClone(body),
      version,
      createdAt: new Date().toISOString(),
      parent: options.parent ?? current?.version,
      reason: options.reason ?? 'manual publish',
    })
    this.workspace.saveOntology(ontology)
    this.workspace.setActive(version)
    this.cache.set(version, ontology)
    this._current = ontology
    this.workspace.appendLedger({
      type: 'ontology/published',
      version,
      parent: ontology.parent,
      reason: ontology.reason,
    })
    this.ctx.emit('ontology/published', ontology, ontology.reason ?? 'manual publish')
    return ontology
  }

  listVersions(): string[] {
    const versions = new Set([...this.workspace.listVersions(), ...this.cache.keys()])
    return [...versions].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
  }

  get(version: string): Ontology | undefined {
    const cached = this.cache.get(version)
    if (cached) return cached
    const loaded = this.workspace.loadVersion(version)
    if (loaded) {
      deepFreeze(loaded)
      this.cache.set(version, loaded)
    }
    return loaded
  }

  activate(version: string, reason = 'manual activate'): Ontology {
    const ontology = this.get(version)
    if (!ontology) throw new Error(`Unknown ontology version: ${version}`)
    this.workspace.setActive(version)
    this._current = ontology
    this.workspace.appendLedger({ type: 'ontology/activated', version, reason })
    this.ctx.emit('ontology/activated', ontology, reason)
    return ontology
  }
}

export interface SqliteSourceServiceConfig {
  databasePath: string
  sourceId?: string
}

/** Cordis wrapper around the read-only SQLite source and profiler. */
export class SqliteSourceService extends Service {
  private readonly source: SqliteSource

  constructor(ctx: Context, config: SqliteSourceServiceConfig) {
    super(ctx, 'source')
    this.source = new SqliteSource(config.databasePath, config.sourceId)
    ctx.effect(() => () => this.source.close())
  }

  get sourceId(): string {
    return this.source.sourceId
  }

  get databasePath(): string {
    return this.source.databasePath
  }

  snapshot() {
    return this.source.snapshot()
  }

  run(sql: string, params: Parameters<SqliteSource['run']>[1]) {
    return this.source.run(sql, params)
  }
}

export interface AgentServiceConfig {
  planner?: Planner
  now?: () => string
}

/**
 * The question entry point. The planner may use an LLM; the compiler never
 * does. This service owns the plan -> compile -> execute path.
 */
export class DataAgentService extends Service {
  static inject = ['ontology', 'source']

  private readonly planner: Planner
  private readonly now: () => string

  constructor(ctx: Context, config: AgentServiceConfig = {}) {
    super(ctx, 'agent')
    this.planner = config.planner ?? new LexicalPlanner()
    this.now = config.now ?? (() => new Date().toISOString())
  }

  async ask(question: string): Promise<AskResult> {
    const startedAt = performance.now()
    const elapsed = () => Math.round((performance.now() - startedAt) * 100) / 100
    let ontology: Ontology
    try {
      ontology = this.ctx.ontology.requireCurrent()
    } catch (error) {
      return {
        status: 'error',
        question,
        code: 'NO_ONTOLOGY',
        message: error instanceof Error ? error.message : String(error),
        latencyMs: elapsed(),
      }
    }
    return this.answerWithOntology(question, ontology, startedAt)
  }

  /**
   * Ask against a candidate ontology without activating it. The caller is
   * responsible for showing that result as a preview, never as the answer of
   * the current published version.
   */
  async askWithOntology(question: string, ontology: Ontology): Promise<AskResult> {
    return this.answerWithOntology(question, ontology, performance.now())
  }

  private async answerWithOntology(
    question: string,
    ontology: Ontology,
    startedAt: number,
  ): Promise<AskResult> {
    const elapsed = () => Math.round((performance.now() - startedAt) * 100) / 100
    const ontologyBody = toOntologyBody(ontology)
    let planned: PlanResult
    try {
      planned = await this.planner.plan({
        question,
        ontology: structuredClone(ontologyBody),
        now: this.now(),
      })
    } catch (error) {
      return {
        status: 'error',
        question,
        code: 'PLANNER_FAILED',
        message: error instanceof Error ? error.message : String(error),
        latencyMs: elapsed(),
      }
    }
    if (!planned.ok) {
      return {
        status: 'needs-clarification',
        question,
        code: planned.issue.code,
        message: planned.issue.message,
        ...(planned.issue.hint ? { hint: planned.issue.hint } : {}),
        latencyMs: elapsed(),
      }
    }

    try {
      const compiled = compileQuery(ontologyBody, planned.plan)
      const rows = this.ctx.source.run(compiled.sql, compiled.params)
      return {
        status: 'answered',
        question,
        ontologyVersion: ontology.version,
        plan: planned.plan,
        sql: compiled.sql,
        params: compiled.params,
        columns: compiled.columns,
        rows,
        latencyMs: elapsed(),
      }
    } catch (error) {
      return {
        status: 'error',
        question,
        code: error instanceof SemanticError ? error.code : 'EXECUTION_FAILED',
        message: error instanceof Error ? error.message : String(error),
        latencyMs: elapsed(),
      }
    }
  }
}

export class EvolutionError extends Error {
  readonly code:
    | 'UNKNOWN_CANDIDATE'
    | 'STALE_CANDIDATE'
    | 'GATE_NOT_PASSED'
    | 'NO_CHANGE'

  constructor(code: EvolutionError['code'], message: string) {
    super(message)
    this.name = 'EvolutionError'
    this.code = code
  }
}

export interface EvolutionServiceConfig {
  cases: EvalCase[]
  planner?: Planner
  now?: () => string
}

/**
 * Closed loop for typed ontology changes: propose, evaluate against the golden
 * suite, and promote only when a case improves with no regression.
 */
export class EvolutionService extends Service {
  static inject = ['ontology', 'source']

  private readonly candidates = new Map<string, CandidateRecord>()
  private readonly cases: EvalCase[]
  private readonly planner: Planner
  private readonly now: () => string
  private readonly workspace: FileWorkspace

  constructor(ctx: Context, config: EvolutionServiceConfig) {
    super(ctx, 'evolution')
    this.cases = config.cases
    this.planner = config.planner ?? new LexicalPlanner()
    this.now = config.now ?? (() => new Date().toISOString())
    this.workspace = new FileWorkspace(ctx.ontology.workspaceDir)
    for (const candidate of this.workspace.listCandidates()) {
      this.candidates.set(candidate.id, candidate)
    }
  }

  list(): CandidateRecord[] {
    return [...this.candidates.values()].map(cloneRecord)
  }

  /**
   * The dev question set is the authority for candidate verdicts. When it
   * changes, passing or rejected verdicts from the old set are no longer
   * evidence: put them back in the queue so they must be evaluated again.
   */
  invalidatePendingEvaluations(reason: string): number {
    let count = 0
    for (const candidate of this.candidates.values()) {
      if (candidate.state !== 'passed' && candidate.state !== 'rejected') continue
      const previous = candidate.state
      candidate.state = 'proposed'
      delete candidate.before
      delete candidate.after
      candidate.improvements = []
      candidate.regressions = []
      this.workspace.saveCandidate(candidate)
      this.workspace.appendLedger({
        type: 'candidate/invalidated',
        candidateId: candidate.id,
        previousVerdict: previous,
        reason,
      })
      count++
    }
    return count
  }

  propose(
    mutation: OntologyMutation,
    meta: { reason?: string; evidence?: string[] } = {},
  ): CandidateRecord {
    const current = this.ctx.ontology.requireCurrent()
    const currentBody = toOntologyBody(current)
    // Apply once at proposal time so a bad target fails before any ledger entry.
    const applied = applyMutation(currentBody, mutation)
    if (stableStringify(applied) === stableStringify(currentBody)) {
      const alreadyPromoted = [...this.candidates.values()].find(
        (candidate) =>
          candidate.state === 'promoted' &&
          candidate.promotedVersion === current.version &&
          stableStringify(candidate.mutation) === stableStringify(mutation),
      )
      if (alreadyPromoted) return cloneRecord(alreadyPromoted)
      throw new EvolutionError('NO_CHANGE', 'This mutation is already true in the current ontology.')
    }

    const baseId = `c-${sha256(stableStringify({ baseVersion: current.version, mutation })).slice(0, 12)}`
    let id = baseId
    const existing = this.candidates.get(id)
    if (existing) {
      if (existing.state === 'proposed' || existing.state === 'passed') {
        const newEvidence = (meta.evidence ?? []).filter((item) => !existing.evidence.includes(item))
        if (newEvidence.length > 0) {
          existing.evidence = [...existing.evidence, ...newEvidence]
          this.workspace.saveCandidate(existing)
          this.workspace.appendLedger({
            type: 'candidate/evidence_added',
            candidateId: id,
            evidence: newEvidence,
          })
        }
        return cloneRecord(existing)
      }
      // A promoted candidate can become live-again only through a new attempt.
      // This happens after a rollback to the version it was proposed against.
      let attempt = 2
      while (this.candidates.has(`${baseId}-${attempt}`)) attempt++
      id = `${baseId}-${attempt}`
    }

    const record: CandidateRecord = {
      id,
      baseVersion: current.version,
      mutation: structuredClone(mutation),
      reason: meta.reason ?? 'unspecified',
      evidence: [...(meta.evidence ?? [])],
      createdAt: new Date().toISOString(),
      state: 'proposed',
      improvements: [],
      regressions: [],
    }
    this.candidates.set(id, record)
    this.workspace.saveCandidate(record)
    this.workspace.appendLedger({
      type: 'candidate/proposed',
      candidateId: id,
      baseVersion: current.version,
      mutation: record.mutation,
      reason: record.reason,
      evidence: record.evidence,
    })
    return cloneRecord(record)
  }

  private requireCandidate(candidateId: string): CandidateRecord {
    const candidate = this.candidates.get(candidateId)
    if (!candidate) throw new EvolutionError('UNKNOWN_CANDIDATE', `Unknown candidate: ${candidateId}`)
    return candidate
  }

  async evaluate(candidateId: string): Promise<CandidateRecord> {
    const candidate = this.requireCandidate(candidateId)
    if (candidate.state !== 'proposed') return cloneRecord(candidate)

    const current = this.ctx.ontology.requireCurrent()
    if (current.version !== candidate.baseVersion) {
      throw new EvolutionError(
        'STALE_CANDIDATE',
        `Candidate ${candidateId} was proposed against ${candidate.baseVersion}; current is ${current.version}.`,
      )
    }
    const beforeBody: OntologyBody = toOntologyBody(current)
    const afterBody = applyMutation(beforeBody, candidate.mutation)
    const before = await runEval({
      body: beforeBody,
      cases: this.cases,
      source: this.ctx.source,
      planner: this.planner,
      now: this.now(),
    })
    const after = await runEval({
      body: afterBody,
      cases: this.cases,
      source: this.ctx.source,
      planner: this.planner,
      now: this.now(),
    })
    const beforePassed = new Set(before.results.filter((result) => result.passed).map((result) => result.id))
    const afterPassed = new Set(after.results.filter((result) => result.passed).map((result) => result.id))
    candidate.improvements = [...afterPassed].filter((id) => !beforePassed.has(id))
    candidate.regressions = [...beforePassed].filter((id) => !afterPassed.has(id))
    candidate.before = { total: before.total, passed: before.passed }
    candidate.after = { total: after.total, passed: after.passed }
    candidate.state =
      candidate.improvements.length > 0 && candidate.regressions.length === 0 ? 'passed' : 'rejected'

    this.workspace.saveCandidate(candidate)
    this.workspace.appendLedger({
      type: 'candidate/evaluated',
      candidateId,
      verdict: candidate.state,
      before: candidate.before,
      after: candidate.after,
      improvements: candidate.improvements,
      regressions: candidate.regressions,
    })
    return cloneRecord(candidate)
  }

  promote(candidateId: string): CandidateRecord {
    const candidate = this.requireCandidate(candidateId)
    if (candidate.state === 'promoted') return cloneRecord(candidate)
    if (candidate.state !== 'passed') {
      throw new EvolutionError(
        'GATE_NOT_PASSED',
        `Candidate ${candidateId} is ${candidate.state}; it needs a passing evaluation first.`,
      )
    }
    const current = this.ctx.ontology.requireCurrent()
    if (current.version !== candidate.baseVersion) {
      throw new EvolutionError(
        'STALE_CANDIDATE',
        `Candidate ${candidateId} was evaluated against ${candidate.baseVersion}; current is ${current.version}.`,
      )
    }
    const nextBody = applyMutation(toOntologyBody(current), candidate.mutation)
    const ontology = this.ctx.ontology.publish(nextBody, {
      reason: `evolution:${candidate.id}`,
      parent: current.version,
    })
    candidate.state = 'promoted'
    candidate.promotedVersion = ontology.version
    this.workspace.saveCandidate(candidate)
    this.workspace.appendLedger({
      type: 'candidate/promoted',
      candidateId,
      from: current.version,
      to: ontology.version,
      mutation: candidate.mutation,
      reason: candidate.reason,
      evidence: candidate.evidence,
    })
    this.ctx.emit('evolution/promoted', cloneRecord(candidate), ontology)
    return cloneRecord(candidate)
  }

  /** The autonomous loop for low-risk typed changes: propose, gate, promote. */
  async evolve(
    mutation: OntologyMutation,
    meta: { reason?: string; evidence?: string[] } = {},
  ): Promise<CandidateRecord> {
    const proposed = this.propose(mutation, meta)
    const evaluated = await this.evaluate(proposed.id)
    if (evaluated.state !== 'passed') return evaluated
    return this.promote(proposed.id)
  }

  rollback(version: string, reason = 'manual rollback'): Ontology {
    const before = this.ctx.ontology.requireCurrent().version
    const ontology = this.ctx.ontology.activate(version, reason)
    this.workspace.appendLedger({
      type: 'evolution/rolled_back',
      from: before,
      to: ontology.version,
      reason,
    })
    return ontology
  }
}
