import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { OntologyBody } from '../domain/ontology.ts'
import { compactTermText, metricTerms } from '../engine/term-match.ts'
import type { FailureRecord, FailureStatus, FailureSuggestion } from './types.ts'

export const FAILURES_FILE = 'failures.json'
const MAX_FAILURES = 100
const MAX_QUESTION_LENGTH = 2000
const STATUSES = new Set<FailureStatus>(['needs-clarification', 'error', 'wrong-answer'])

export class FailureError extends Error {
  readonly code: 'INVALID_FAILURE' | 'FAILURE_NOT_FOUND' | 'NO_SUFFICIENT_EVIDENCE'

  constructor(code: FailureError['code'], message: string) {
    super(message)
    this.name = 'FailureError'
    this.code = code
  }
}

interface FailureFile {
  version: 1
  failures: FailureRecord[]
}

function normalizeQuestion(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, ' ')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function loadFailures(workspaceDir: string): FailureRecord[] {
  const file = join(workspaceDir, FAILURES_FILE)
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.failures)) {
      throw new Error('unsupported failures file')
    }
    return raw.failures.filter((value): value is FailureRecord => {
      if (!isRecord(value)) return false
      return (
        typeof value.id === 'string' &&
        typeof value.question === 'string' &&
        typeof value.firstSeenAt === 'string' &&
        typeof value.lastSeenAt === 'string' &&
        typeof value.count === 'number' &&
        typeof value.status === 'string' &&
        STATUSES.has(value.status as FailureStatus)
      )
    })
  } catch (error) {
    console.warn(
      `Ignored an unreadable failures file at ${file}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return []
  }
}

export function saveFailures(workspaceDir: string, failures: FailureRecord[]): void {
  const file = join(workspaceDir, FAILURES_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const payload: FailureFile = { version: 1, failures }
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}

/**
 * Record a failed question without duplicating the same wording. Returns the
 * affected record and mutates the array in place so existing runtime readers
 * keep the same reference.
 */
export function recordFailure(
  failures: FailureRecord[],
  input: Record<string, unknown>,
  at: string,
): FailureRecord {
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  if (!question) throw new FailureError('INVALID_FAILURE', '失败问题不能为空。')
  if (question.length > MAX_QUESTION_LENGTH) {
    throw new FailureError('INVALID_FAILURE', `失败问题不能超过 ${MAX_QUESTION_LENGTH} 个字符。`)
  }
  const status = input.status === undefined ? 'wrong-answer' : input.status
  if (typeof status !== 'string' || !STATUSES.has(status as FailureStatus)) {
    throw new FailureError('INVALID_FAILURE', '失败类型无效。')
  }
  const code = typeof input.code === 'string' && input.code.trim() ? input.code.trim().slice(0, 100) : undefined
  const ontologyVersion =
    typeof input.ontologyVersion === 'string' && input.ontologyVersion.trim()
      ? input.ontologyVersion.trim()
      : undefined

  const existing = failures.find(
    (item) => normalizeQuestion(item.question) === normalizeQuestion(question),
  )
  if (existing) {
    existing.status = status as FailureStatus
    existing.lastSeenAt = at
    existing.count += 1
    existing.code = code
    existing.ontologyVersion = ontologyVersion
    failures.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    return existing
  }

  const record: FailureRecord = {
    id: `f-${randomUUID().slice(0, 10)}`,
    question,
    firstSeenAt: at,
    lastSeenAt: at,
    count: 1,
    status: status as FailureStatus,
    ...(code ? { code } : {}),
    ...(ontologyVersion ? { ontologyVersion } : {}),
  }
  failures.unshift(record)
  if (failures.length > MAX_FAILURES) failures.splice(MAX_FAILURES)
  return record
}

export function dismissFailure(failures: FailureRecord[], id: string): void {
  const index = failures.findIndex((item) => item.id === id)
  if (index < 0) throw new FailureError('FAILURE_NOT_FOUND', '找不到这条失败记录。')
  failures.splice(index, 1)
}

function appearanceOf(question: string, term: string): string | undefined {
  const compact = compactTermText(term)
  if (compact.length < 2) return undefined
  const normalized = compactTermText(question)
  if (normalized.includes(compact)) return term
  if (/^[a-z][a-z0-9]*$/i.test(term) && normalized.includes(`${compact}s`)) return `${term}s`
  return undefined
}

/**
 * Deterministic, inspectable first suggestion. It only fires for a missing
 * metric when a term from an entity also appears in the question, and proposes
 * a synonym on that entity's count metric. Other failure kinds remain for a
 * human to classify instead of inventing a change.
 */
export function suggestFailureMutation(
  failure: FailureRecord,
  ontology: OntologyBody,
): FailureSuggestion | undefined {
  if (failure.status !== 'needs-clarification' || failure.code !== 'NO_METRIC') return undefined
  for (const entity of Object.values(ontology.entities)) {
    const sourceTerms = [entity.name, entity.label, ...entity.synonyms]
    let synonym: string | undefined
    for (const term of sourceTerms) {
      synonym = appearanceOf(failure.question, term)
      if (synonym) break
    }
    if (!synonym) continue
    const metrics = Object.values(ontology.metrics)
      .filter((metric) => metric.entity === entity.name)
      .filter((metric) => !metricTerms(metric).some((term) => compactTermText(term) === compactTermText(synonym!)))
      .sort((a, b) => Number(b.agg === 'count') - Number(a.agg === 'count') || a.name.localeCompare(b.name))
    const metric = metrics[0]
    if (!metric) continue
    return {
      mutation: { type: 'add-metric-synonym', metric: metric.name, synonym },
      summary: `问题里出现实体词「${synonym}」。可把「${synonym}」加入指标「${metric.label}」的同义词，再走开发集门禁。`,
      evidence: [`failure:${failure.id}`, `entity:${entity.name}`, `metric:${metric.name}`],
    }
  }
  return undefined
}
