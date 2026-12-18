import { performance } from 'node:perf_hooks'
import type { JsonScalar } from '../domain/ontology.ts'
import {
  judgeCase,
  type Phase4Observation,
} from './schema-baseline.ts'

export interface Phase4QuestionCase {
  id: string
  question: string
  category: string
  difficulty?: string
  expected?: Array<Record<string, JsonScalar>>
  expectClarification?: boolean
  orderSensitive?: boolean
}

export interface Phase4QuestionSet {
  name: string
  version: string
  cases: Phase4QuestionCase[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonScalar(value: unknown): value is JsonScalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function parseExpectedRows(value: unknown, caseId: string): Array<Record<string, JsonScalar>> {
  if (!Array.isArray(value)) throw new Error(`Case ${caseId} expected must be an array.`)
  let columns: string[] | undefined
  return value.map((rawRow, rowIndex) => {
    if (!isRecord(rawRow)) throw new Error(`Case ${caseId} expected row ${rowIndex} must be an object.`)
    const keys = Object.keys(rawRow)
    if (columns === undefined) columns = keys
    else if (keys.length !== columns.length || keys.some((key, index) => key !== columns![index])) {
      throw new Error(`Case ${caseId} expected rows must share the same column order.`)
    }
    const row: Record<string, JsonScalar> = {}
    for (const key of keys) {
      const cell = rawRow[key]
      if (!isJsonScalar(cell)) {
        throw new Error(`Case ${caseId} expected row ${rowIndex} has a non-scalar ${key}.`)
      }
      row[key] = cell
    }
    return row
  })
}

/**
 * Validate the frozen Phase 4 question file before any API call. By default
 * the split must be 18 cases: 12 answerable and 6 clarification. Tests and
 * dry runs can pass allowAnyCount explicitly.
 */
export function parsePhase4QuestionSet(
  jsonText: string,
  options: { allowAnyCount?: boolean } = {},
): Phase4QuestionSet {
  let raw: unknown
  try {
    raw = JSON.parse(jsonText) as unknown
  } catch {
    throw new Error('Question file is not valid JSON.')
  }
  if (!isRecord(raw)) throw new Error('Question file must be a JSON object.')
  const name = requireText(raw.name, 'name')
  const version =
    typeof raw.version === 'number' && Number.isFinite(raw.version)
      ? String(raw.version)
      : requireText(raw.version, 'version')
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error('Question file needs a non-empty cases array.')
  }
  if (raw.cases.length > 500) throw new Error('A question file may contain at most 500 cases.')

  const ids = new Set<string>()
  const cases = raw.cases.map((value, index): Phase4QuestionCase => {
    if (!isRecord(value)) throw new Error(`cases[${index}] must be an object.`)
    const id = requireText(value.id, `cases[${index}].id`)
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id)) {
      throw new Error(`cases[${index}].id contains unsupported characters.`)
    }
    if (ids.has(id)) throw new Error(`Duplicate case id: ${id}`)
    ids.add(id)
    const question = requireText(value.question, `cases[${index}].question`)
    const category =
      value.category === undefined ? 'uncategorized' : requireText(value.category, `cases[${index}].category`)
    if (value.difficulty !== undefined && typeof value.difficulty !== 'string') {
      throw new Error(`cases[${index}].difficulty must be a string.`)
    }
    if (value.expectClarification !== undefined && typeof value.expectClarification !== 'boolean') {
      throw new Error(`cases[${index}].expectClarification must be a boolean.`)
    }
    if (value.orderSensitive !== undefined && typeof value.orderSensitive !== 'boolean') {
      throw new Error(`cases[${index}].orderSensitive must be a boolean.`)
    }

    const expectClarification = value.expectClarification === true
    if (expectClarification) {
      if (value.expected !== undefined) {
        throw new Error(`Case ${id} cannot have both expected and expectClarification.`)
      }
      return {
        id,
        question,
        category,
        ...(value.difficulty !== undefined ? { difficulty: value.difficulty } : {}),
        expectClarification: true,
        ...(value.orderSensitive !== undefined ? { orderSensitive: value.orderSensitive } : {}),
      }
    }
    if (value.expected === undefined) {
      throw new Error(`Case ${id} needs expected rows or expectClarification.`)
    }
    const expected = parseExpectedRows(value.expected, id)
    return {
      id,
      question,
      category,
      ...(value.difficulty !== undefined ? { difficulty: value.difficulty } : {}),
      expected,
      ...(value.orderSensitive !== undefined ? { orderSensitive: value.orderSensitive } : {}),
    }
  })

  if (options.allowAnyCount !== true) {
    const answerable = cases.filter((item) => item.expectClarification !== true).length
    const clarification = cases.length - answerable
    if (cases.length !== 18 || answerable !== 12 || clarification !== 6) {
      throw new Error(
        `Question file must contain 18 cases (12 answerable, 6 clarification); found ` +
          `${cases.length} (${answerable} answerable, ${clarification} clarification). ` +
          'Pass --allow-any-count to override this check.',
      )
    }
  }
  return { name, version, cases }
}

export type Phase4Arm = 'treatment' | 'baseline'
export type Phase4Outcome = 'correct' | 'wrong' | 'error'
export type Phase4CaseKind = 'answerable' | 'clarification'

export interface Phase4Usage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens: number
}

export function emptyPhase4Usage(): Phase4Usage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0 }
}

/**
 * The arm-specific adapter returns an observation, not a score. The runner
 * owns the timing and the deterministic judge.
 */
export interface Phase4ArmResponse {
  kind: 'sql' | 'clarification' | 'error'
  executed?: boolean
  rows?: Array<Record<string, JsonScalar>>
  status?: string
  code?: string
  ontologyVersion?: string
  attempts: number
  usage: Phase4Usage
  /** Consumed exploration queries for the bounded schema exploration baseline. */
  explorationQueries?: number
  /** Short, non-question failure category supplied by the adapter. */
  detail?: string
  sql?: string
}

export type Phase4ArmRunner = (input: {
  question: string
  testCase: Phase4QuestionCase
  trial: number
}) => Promise<Phase4ArmResponse>

export interface Phase4Result {
  arm: Phase4Arm
  caseId: string
  trial: number
  caseKind: Phase4CaseKind
  outcome: Phase4Outcome
  latencyMs: number
  attempts: number
  usage: Phase4Usage
  explorationQueries?: number
  detail?: string
  status?: string
  ontologyVersion?: string
  answerKind?: 'sql' | 'clarification' | null
  sqlExecuted?: boolean
  sql?: string
}

export interface Phase4PassRatio {
  passed: number
  total: number
  rate: number | null
}

export interface Phase4CountRatio {
  count: number
  total: number
  rate: number | null
}

export interface Phase4ArmSummary {
  calls: number
  answerable: Phase4PassRatio
  clarification: Phase4PassRatio
  overall: Phase4PassRatio
  wrongAnswers: Phase4CountRatio
  errors: Phase4CountRatio
  latencyMs: { mean: number | null; p50: number | null; p95: number | null }
  tokens: Phase4Usage
  attempts: { total: number; mean: number | null; max: number | null }
  explorationQueries?: { total: number; mean: number | null; max: number | null }
  perTrialAnswerable: Array<{ trial: number; passed: number; total: number }>
}

export interface Phase4PairedArmComparison {
  treatment: Phase4PassRatio
  baseline: Phase4PassRatio
  deltaPercentagePoints: number | null
}

export interface Phase4PairedSummary {
  comparisons: number
  answerable: Phase4PairedArmComparison
  clarification: Phase4PairedArmComparison
  overall: Phase4PairedArmComparison
  wrongAnswers: { treatment: number; baseline: number; delta: number }
  errors: { treatment: number; baseline: number; delta: number }
  outcomes: {
    bothCorrect: number
    treatmentOnlyCorrect: number
    baselineOnlyCorrect: number
    neitherCorrect: number
  }
}

export interface Phase4Summary {
  treatment: Phase4ArmSummary
  baseline: Phase4ArmSummary
  paired: Phase4PairedSummary
}

export interface RunPhase4Options {
  cases: Phase4QuestionCase[]
  trials: number
  treatment: Phase4ArmRunner
  baseline: Phase4ArmRunner
  includeSql?: boolean
  onCall?: (result: Phase4Result) => void
}

export interface Phase4Comparison {
  results: Phase4Result[]
  summary: Phase4Summary
}

function roundHundredths(value: number): number {
  return Math.round(value * 100) / 100
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]!
}

function usageOf(value: Phase4Usage | undefined): Phase4Usage {
  return {
    promptTokens: value?.promptTokens ?? 0,
    completionTokens: value?.completionTokens ?? 0,
    totalTokens: value?.totalTokens ?? 0,
    cachedPromptTokens: value?.cachedPromptTokens ?? 0,
  }
}

function compactDetail(parts: Array<string | undefined>, question: string): string | undefined {
  const values = parts.filter(
    (part): part is string => typeof part === 'string' && part.trim() !== '',
  )
  if (values.length === 0) return undefined
  let joined = values.join('; ').replace(/\s+/g, ' ').trim()
  for (const candidate of new Set([question, question.replace(/\s+/g, ' ').trim()])) {
    if (candidate.length >= 4) joined = joined.split(candidate).join('[question omitted]')
  }
  return joined.length > 240 ? `${joined.slice(0, 237)}...` : joined
}

function observationOf(response: Phase4ArmResponse): Phase4Observation {
  if (response.kind === 'error') return { kind: 'error' }
  if (response.kind === 'clarification') return { kind: 'clarification' }
  if (response.executed === true) {
    return { kind: 'sql', executed: true, rows: response.rows ?? [] }
  }
  return { kind: 'sql', executed: false }
}

async function runOne(
  arm: Phase4Arm,
  runner: Phase4ArmRunner,
  testCase: Phase4QuestionCase,
  trial: number,
  includeSql: boolean,
): Promise<Phase4Result> {
  const started = performance.now()
  let response: Phase4ArmResponse
  try {
    response = await runner({ question: testCase.question, testCase, trial })
  } catch {
    response = { kind: 'error', attempts: 0, usage: emptyPhase4Usage(), detail: 'arm-call-threw' }
  }
  const latencyMs = roundHundredths(performance.now() - started)
  const judgement = judgeCase(testCase, observationOf(response))
  const caseKind: Phase4CaseKind =
    testCase.expectClarification === true ? 'clarification' : 'answerable'
  const detail =
    judgement.outcome === 'correct'
      ? undefined
      : compactDetail([response.detail, judgement.detail], testCase.question)
  const result: Phase4Result = {
    arm,
    caseId: testCase.id,
    trial,
    caseKind,
    outcome: judgement.outcome,
    latencyMs,
    attempts: response.attempts,
    usage: usageOf(response.usage),
  }
  if (response.explorationQueries !== undefined) {
    result.explorationQueries = response.explorationQueries
  }
  if (detail !== undefined) result.detail = detail
  if (arm === 'treatment') {
    if (response.status !== undefined) result.status = response.status
    if (response.ontologyVersion !== undefined) result.ontologyVersion = response.ontologyVersion
  } else {
    result.answerKind = response.kind === 'error' ? null : response.kind
    result.sqlExecuted = response.kind === 'sql' && response.executed === true
  }
  if (includeSql && response.sql !== undefined) result.sql = response.sql
  return result
}

function ratioOf(passed: number, total: number): Phase4PassRatio {
  return { passed, total, rate: total === 0 ? null : passed / total }
}

function countRatioOf(count: number, total: number): Phase4CountRatio {
  return { count, total, rate: total === 0 ? null : count / total }
}

function summarizeArm(results: Phase4Result[], arm: Phase4Arm, trials: number): Phase4ArmSummary {
  const own = results.filter((result) => result.arm === arm)
  const answerable = own.filter((result) => result.caseKind === 'answerable')
  const clarification = own.filter((result) => result.caseKind === 'clarification')
  const passedAnswerable = answerable.filter((result) => result.outcome === 'correct').length
  const passedClarification = clarification.filter((result) => result.outcome === 'correct').length
  const passedOverall = own.filter((result) => result.outcome === 'correct').length
  const wrongAnswers = own.filter((result) => result.outcome === 'wrong').length
  const errors = own.filter((result) => result.outcome === 'error').length
  const latencies = own.map((result) => result.latencyMs)
  const meanLatency =
    latencies.length === 0
      ? null
      : roundHundredths(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)
  const tokens = emptyPhase4Usage()
  let attemptTotal = 0
  let attemptMax = 0
  let explorationQueryTotal = 0
  let explorationQueryMax = 0
  let hasExplorationQueries = false
  for (const result of own) {
    tokens.promptTokens += result.usage.promptTokens
    tokens.completionTokens += result.usage.completionTokens
    tokens.totalTokens += result.usage.totalTokens
    tokens.cachedPromptTokens += result.usage.cachedPromptTokens
    attemptTotal += result.attempts
    attemptMax = Math.max(attemptMax, result.attempts)
    if (result.explorationQueries !== undefined) {
      hasExplorationQueries = true
      explorationQueryTotal += result.explorationQueries
      explorationQueryMax = Math.max(explorationQueryMax, result.explorationQueries)
    }
  }
  const perTrialAnswerable = Array.from({ length: trials }, (_, index) => {
    const trial = index + 1
    const trialCases = answerable.filter((result) => result.trial === trial)
    return {
      trial,
      passed: trialCases.filter((result) => result.outcome === 'correct').length,
      total: trialCases.length,
    }
  })
  return {
    calls: own.length,
    answerable: ratioOf(passedAnswerable, answerable.length),
    clarification: ratioOf(passedClarification, clarification.length),
    overall: ratioOf(passedOverall, own.length),
    wrongAnswers: countRatioOf(wrongAnswers, own.length),
    errors: countRatioOf(errors, own.length),
    latencyMs: {
      mean: meanLatency,
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
    },
    tokens,
    attempts: {
      total: attemptTotal,
      mean: own.length === 0 ? null : roundHundredths(attemptTotal / own.length),
      max: own.length === 0 ? null : attemptMax,
    },
    ...(hasExplorationQueries
      ? {
          explorationQueries: {
            total: explorationQueryTotal,
            mean: own.length === 0 ? null : roundHundredths(explorationQueryTotal / own.length),
            max: explorationQueryMax,
          },
        }
      : {}),
    perTrialAnswerable,
  }
}

function pairedBlock(
  treatment: Phase4PassRatio,
  baseline: Phase4PassRatio,
): Phase4PairedArmComparison {
  const deltaPercentagePoints =
    treatment.rate === null || baseline.rate === null
      ? null
      : roundHundredths((treatment.rate - baseline.rate) * 100)
  return {
    treatment: { ...treatment },
    baseline: { ...baseline },
    deltaPercentagePoints,
  }
}

/** Deterministic summary over the compact per-call results array. */
export function summarizePhase4Comparison(
  results: Phase4Result[],
  trials: number,
): Phase4Summary {
  const treatment = summarizeArm(results, 'treatment', trials)
  const baseline = summarizeArm(results, 'baseline', trials)
  const pairs = new Map<string, { treatment?: Phase4Result; baseline?: Phase4Result }>()
  for (const result of results) {
    const key = `${result.caseId}\u0000${result.trial}`
    const pair = pairs.get(key) ?? {}
    pair[result.arm] = result
    pairs.set(key, pair)
  }
  const outcomes = { bothCorrect: 0, treatmentOnlyCorrect: 0, baselineOnlyCorrect: 0, neitherCorrect: 0 }
  for (const pair of pairs.values()) {
    const treatmentCorrect = pair.treatment?.outcome === 'correct'
    const baselineCorrect = pair.baseline?.outcome === 'correct'
    if (treatmentCorrect && baselineCorrect) outcomes.bothCorrect++
    else if (treatmentCorrect) outcomes.treatmentOnlyCorrect++
    else if (baselineCorrect) outcomes.baselineOnlyCorrect++
    else outcomes.neitherCorrect++
  }
  return {
    treatment,
    baseline,
    paired: {
      comparisons: pairs.size,
      answerable: pairedBlock(treatment.answerable, baseline.answerable),
      clarification: pairedBlock(treatment.clarification, baseline.clarification),
      overall: pairedBlock(treatment.overall, baseline.overall),
      wrongAnswers: {
        treatment: treatment.wrongAnswers.count,
        baseline: baseline.wrongAnswers.count,
        delta: treatment.wrongAnswers.count - baseline.wrongAnswers.count,
      },
      errors: {
        treatment: treatment.errors.count,
        baseline: baseline.errors.count,
        delta: treatment.errors.count - baseline.errors.count,
      },
      outcomes,
    },
  }
}

/**
 * Run every case in every trial on both arms. Arm order alternates with trial
 * parity (odd trials treatment first, even trials baseline first). Both arms
 * receive the same question string and the timing covers only the arm call,
 * never setup. The runner itself never prints questions or writes state.
 */
export async function runPhase4Comparison(options: RunPhase4Options): Promise<Phase4Comparison> {
  if (!Number.isInteger(options.trials) || options.trials < 1) {
    throw new Error('trials must be a positive integer.')
  }
  const results: Phase4Result[] = []
  const runners: Record<Phase4Arm, Phase4ArmRunner> = {
    treatment: options.treatment,
    baseline: options.baseline,
  }
  for (let trial = 1; trial <= options.trials; trial++) {
    const armOrder: Phase4Arm[] =
      trial % 2 === 1 ? ['treatment', 'baseline'] : ['baseline', 'treatment']
    for (const testCase of options.cases) {
      for (const arm of armOrder) {
        const result = await runOne(
          arm,
          runners[arm],
          testCase,
          trial,
          options.includeSql === true,
        )
        results.push(result)
        options.onCall?.(result)
      }
    }
  }
  return { results, summary: summarizePhase4Comparison(results, options.trials) }
}
