import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EvalCase } from '../domain/evolution.ts'
import type { JsonScalar } from '../domain/ontology.ts'

const ISSUE_CODES = new Set([
  'NO_METRIC',
  'AMBIGUOUS_METRIC',
  'AMBIGUOUS_FILTER',
  'UNREACHABLE_FIELD',
  'UNSUPPORTED_TIME',
  'INVALID_LIMIT',
  'INVALID_QUESTION',
])
const MAX_CASES = 2000
const MAX_QUESTION_LENGTH = 2000
export const DEV_CASES_FILE = 'dev-cases.json'

export class DevCaseError extends Error {
  readonly code: 'INVALID_CASE' | 'DUPLICATE_CASE' | 'CASE_NOT_FOUND'

  constructor(code: DevCaseError['code'], message: string) {
    super(message)
    this.name = 'DevCaseError'
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown): value is JsonScalar {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    value === null ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function questionKey(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, ' ')
}

function validateQuestion(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DevCaseError('INVALID_CASE', '开发题的问题不能为空。')
  }
  const question = value.trim()
  if (question.length > MAX_QUESTION_LENGTH) {
    throw new DevCaseError('INVALID_CASE', `开发题的问题不能超过 ${MAX_QUESTION_LENGTH} 个字符。`)
  }
  return question
}

function expectClarificationOf(input: Record<string, unknown>): boolean {
  if (input.expectClarification !== undefined && typeof input.expectClarification !== 'boolean') {
    throw new DevCaseError('INVALID_CASE', 'expectClarification 必须是布尔值。')
  }
  return input.expectClarification === true
}

function validateExpected(value: unknown): Array<Record<string, JsonScalar>> {
  if (!Array.isArray(value)) {
    throw new DevCaseError('INVALID_CASE', '可答题必须给出 expected 结果行。')
  }
  return value.map((row, index) => {
    if (!isRecord(row)) {
      throw new DevCaseError('INVALID_CASE', `expected 第 ${index + 1} 行必须是对象。`)
    }
    const output: Record<string, JsonScalar> = {}
    for (const [key, cell] of Object.entries(row)) {
      if (!isScalar(cell)) {
        throw new DevCaseError('INVALID_CASE', `expected 第 ${index + 1} 行的 ${key} 必须是标量。`)
      }
      output[key] = cell
    }
    return output
  })
}

function validateAcceptableCodes(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((code) => typeof code !== 'string' || !ISSUE_CODES.has(code))) {
    throw new DevCaseError('INVALID_CASE', 'acceptableCodes 含有不支持的澄清代码。')
  }
  return [...new Set(value as string[])]
}

function normalizeCaseValues(
  input: Record<string, unknown>,
  context: string,
): Pick<EvalCase, 'expected' | 'expectClarification' | 'acceptableCodes'> {
  const expectsClarification = expectClarificationOf(input)
  if (expectsClarification) {
    if (input.expected !== undefined) {
      throw new DevCaseError('INVALID_CASE', `${context}: 一个开发题不能同时期待结果和澄清。`)
    }
    const acceptableCodes = validateAcceptableCodes(input.acceptableCodes)
    return {
      expectClarification: true,
      ...(acceptableCodes ? { acceptableCodes } : {}),
    }
  }
  if (input.acceptableCodes !== undefined) {
    throw new DevCaseError('INVALID_CASE', `${context}: 只有期待澄清的开发题才能有 acceptableCodes。`)
  }
  if (input.expected === undefined) {
    throw new DevCaseError('INVALID_CASE', `${context}: 可答题必须给出 expected 结果行。`)
  }
  return { expected: validateExpected(input.expected) }
}

export function createDevCase(input: unknown, existing: EvalCase[]): EvalCase {
  if (!isRecord(input)) throw new DevCaseError('INVALID_CASE', '开发题必须是对象。')
  const question = validateQuestion(input.question)
  if (existing.some((testCase) => questionKey(testCase.question) === questionKey(question))) {
    throw new DevCaseError('DUPLICATE_CASE', '这个工作区已经有同样的开发题。')
  }
  if (existing.length >= MAX_CASES) {
    throw new DevCaseError('INVALID_CASE', `每个工作区最多 ${MAX_CASES} 条开发题。`)
  }
  const values = normalizeCaseValues(input, '新开发题')
  return {
    id: `d-${randomUUID().slice(0, 12)}`,
    question,
    ...values,
  }
}

function parseStoredCase(value: unknown, index: number): EvalCase {
  if (!isRecord(value)) throw new DevCaseError('INVALID_CASE', `第 ${index + 1} 条开发题不是对象。`)
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : ''
  if (!id) throw new DevCaseError('INVALID_CASE', `第 ${index + 1} 条开发题缺少 id。`)
  return {
    id,
    question: validateQuestion(value.question),
    ...normalizeCaseValues(value, `开发题 ${id}`),
  }
}

export function loadDevCases(workspaceDir: string): EvalCase[] | null {
  const file = join(workspaceDir, DEV_CASES_FILE)
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.cases)) {
      throw new DevCaseError('INVALID_CASE', '开发题文件版本或格式不受支持。')
    }
    const cases = raw.cases.map(parseStoredCase)
    if (cases.length > MAX_CASES) throw new DevCaseError('INVALID_CASE', '开发题数量超过上限。')
    const seen = new Set<string>()
    for (const testCase of cases) {
      const key = questionKey(testCase.question)
      if (seen.has(key)) throw new DevCaseError('INVALID_CASE', '开发题文件里有重复问题。')
      seen.add(key)
    }
    return cases
  } catch (error) {
    console.warn(
      `Ignored an unreadable dev question file at ${file}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

export function saveDevCases(workspaceDir: string, cases: EvalCase[]): void {
  const file = join(workspaceDir, DEV_CASES_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(temporary, `${JSON.stringify({ version: 1, cases }, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}
