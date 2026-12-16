import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import type { AskResult } from '../domain/agent.ts'
import type {
  HoldoutCase,
  HoldoutCaseOutcome,
  HoldoutEvaluation,
  HoldoutSet,
  HoldoutSummary,
  LoadedHoldout,
} from '../domain/holdout.ts'
import type { JsonScalar } from '../domain/ontology.ts'
import { sha256 } from './digest.ts'
import { compareRows } from './evaluate.ts'

const ALLOWED_CLARIFICATION_CODES = new Set([
  'NO_METRIC',
  'AMBIGUOUS_METRIC',
  'AMBIGUOUS_FILTER',
  'UNREACHABLE_FIELD',
  'UNSUPPORTED_TIME',
  'INVALID_LIMIT',
  'INVALID_QUESTION',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown): value is JsonScalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string.`)
  return value.trim()
}

/** Validate every field before a holdout file is allowed into a run. */
export function parseHoldoutSet(jsonText: string): HoldoutSet {
  let raw: unknown
  try {
    raw = JSON.parse(jsonText) as unknown
  } catch {
    throw new Error('Holdout file is not valid JSON.')
  }
  if (!isRecord(raw)) throw new Error('Holdout file must be a JSON object.')
  const name = requireText(raw.name, 'name')
  const version = requireText(raw.version, 'version')
  if (raw.createdAt !== undefined && typeof raw.createdAt !== 'string') {
    throw new Error('createdAt must be a string.')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new Error('description must be a string.')
  }
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error('cases must be a non-empty array.')
  }
  if (raw.cases.length > 500) throw new Error('A holdout set may contain at most 500 cases.')

  const ids = new Set<string>()
  const questions = new Set<string>()
  const cases: HoldoutCase[] = raw.cases.map((value, index) => {
    if (!isRecord(value)) throw new Error(`cases[${index}] must be an object.`)
    const id = requireText(value.id, `cases[${index}].id`)
    if (!/^[a-zA-Z0-9_-]{2,80}$/.test(id)) {
      throw new Error(`cases[${index}].id contains unsupported characters.`)
    }
    if (ids.has(id)) throw new Error(`Duplicate holdout case id: ${id}`)
    ids.add(id)
    const question = requireText(value.question, `cases[${index}].question`)
    const questionKey = question.toLowerCase().replace(/\s+/g, '')
    if (questions.has(questionKey)) throw new Error(`Duplicate holdout question at ${id}.`)
    questions.add(questionKey)
    const category =
      value.category === undefined
        ? 'uncategorized'
        : requireText(value.category, `cases[${index}].category`)
    if (value.difficulty !== undefined && typeof value.difficulty !== 'string') {
      throw new Error(`cases[${index}].difficulty must be a string.`)
    }

    const expectClarification = value.expectClarification === true
    const hasExpected = value.expected !== undefined
    if (expectClarification && hasExpected) {
      throw new Error(`Holdout case ${id} cannot have both expected and expectClarification.`)
    }
    if (!expectClarification && !hasExpected) {
      throw new Error(`Holdout case ${id} needs expected rows or expectClarification.`)
    }
    if (expectClarification) {
      if (value.expected !== undefined) throw new Error(`Holdout case ${id} has an unexpected expected field.`)
      const codes = value.acceptableCodes
      if (codes !== undefined) {
        if (!Array.isArray(codes) || codes.some((code) => typeof code !== 'string' || !ALLOWED_CLARIFICATION_CODES.has(code))) {
          throw new Error(`Holdout case ${id} has an invalid acceptableCodes list.`)
        }
      }
      return {
        id,
        question,
        category,
        ...(typeof value.difficulty === 'string' ? { difficulty: value.difficulty } : {}),
        expectClarification: true,
        ...(Array.isArray(codes) && codes.length > 0 ? { acceptableCodes: codes as string[] } : {}),
      }
    }
    if (!Array.isArray(value.expected)) throw new Error(`Holdout case ${id}'s expected value must be an array.`)
    if (value.acceptableCodes !== undefined) {
      throw new Error(`Holdout case ${id} is answerable and cannot have acceptableCodes.`)
    }
    const expected = value.expected.map((row, rowIndex): Record<string, JsonScalar> => {
      if (!isRecord(row)) throw new Error(`Holdout case ${id} expected row ${rowIndex} must be an object.`)
      const output: Record<string, JsonScalar> = {}
      for (const [column, cell] of Object.entries(row)) {
        if (!isScalar(cell)) {
          throw new Error(`Holdout case ${id} expected row ${rowIndex} has a non-scalar ${column}.`)
        }
        output[column] = cell
      }
      return output
    })
    return {
      id,
      question,
      category,
      ...(typeof value.difficulty === 'string' ? { difficulty: value.difficulty } : {}),
      expected,
    }
  })
  return {
    name,
    version,
    ...(typeof raw.createdAt === 'string' ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    cases,
  }
}

export function loadHoldoutFile(path: string): LoadedHoldout {
  const text = readFileSync(path, 'utf8')
  return { set: parseHoldoutSet(text), sha256: sha256(text) }
}

function summarize(outcomes: HoldoutCaseOutcome[]): HoldoutSummary {
  const summary: HoldoutSummary = {
    total: outcomes.length,
    passed: 0,
    answerable: { total: 0, passed: 0 },
    clarification: { total: 0, passed: 0 },
    errors: 0,
    byCategory: {},
  }
  for (const outcome of outcomes) {
    if (outcome.passed) summary.passed++
    const bucket = outcome.kind === 'rows' ? summary.answerable : summary.clarification
    bucket.total++
    if (outcome.passed) bucket.passed++
    const category = (summary.byCategory[outcome.category] ??= { total: 0, passed: 0 })
    category.total++
    if (outcome.passed) category.passed++
    if (outcome.reason === 'THREW' || outcome.reason?.startsWith('ERROR_')) summary.errors++
  }
  return summary
}

/**
 * Run a holdout through the same agent entry point as the UI. Only an aggregate
 * summary is meant for the platform state; `outcomes` exist for the evaluator.
 */
export async function evaluateHoldout(
  cases: HoldoutCase[],
  ask: (question: string) => Promise<AskResult>,
): Promise<HoldoutEvaluation> {
  const startedAt = new Date().toISOString()
  const startedAtMs = performance.now()
  const outcomes: HoldoutCaseOutcome[] = []

  for (const testCase of cases) {
    const kind = testCase.expectClarification ? 'clarification' : 'rows'
    let result: AskResult | undefined
    try {
      result = await ask(testCase.question)
    } catch {
      outcomes.push({
        id: testCase.id,
        category: testCase.category ?? 'uncategorized',
        ...(testCase.difficulty ? { difficulty: testCase.difficulty } : {}),
        kind,
        passed: false,
        reason: 'THREW',
      })
      continue
    }

    let passed = false
    let reason: string | undefined
    if (kind === 'clarification') {
      if (result.status === 'needs-clarification') {
        passed = !testCase.acceptableCodes || testCase.acceptableCodes.includes(result.code)
        if (!passed) reason = 'CLARIFICATION_CODE_MISMATCH'
      } else if (result.status === 'answered') {
        reason = 'ANSWERED_UNANSWERABLE'
      } else {
        reason = `ERROR_${result.code}`
      }
    } else if (result.status !== 'answered') {
      reason = result.status === 'needs-clarification' ? `CLARIFIED_${result.code}` : `ERROR_${result.code}`
    } else if (!compareRows(result.rows, testCase.expected ?? [], result.plan.orderBy !== undefined)) {
      reason = 'ROWS_DIFFER'
    } else {
      passed = true
    }

    outcomes.push({
      id: testCase.id,
      category: testCase.category ?? 'uncategorized',
      ...(testCase.difficulty ? { difficulty: testCase.difficulty } : {}),
      kind,
      passed,
      ...(reason ? { reason } : {}),
    })
  }

  return {
    summary: summarize(outcomes),
    outcomes,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round((performance.now() - startedAtMs) * 100) / 100,
  }
}
