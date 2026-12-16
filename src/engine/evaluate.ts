import type { JsonScalar, OntologyBody } from '../domain/ontology.ts'
import type { QuerySource } from '../domain/source.ts'
import type { EvalCase, EvalCaseResult, EvalReport } from '../domain/evolution.ts'
import type { Planner } from '../domain/query.ts'
import { compileQuery, SemanticError } from './semantic-compiler.ts'

export interface RunEvalOptions {
  body: OntologyBody
  cases: EvalCase[]
  source: QuerySource
  planner: Planner
  now: string
}

function roundNumber(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

function canonicalRow(row: Record<string, JsonScalar>): string {
  const keys = Object.keys(row).sort()
  return JSON.stringify(
    keys.map((key) => {
      const value = row[key]
      return [key, typeof value === 'number' ? roundNumber(value) : value]
    }),
  )
}

export function compareRows(
  actual: Array<Record<string, JsonScalar>>,
  expected: Array<Record<string, JsonScalar>>,
  ordered: boolean,
): boolean {
  const left = actual.map(canonicalRow)
  const right = expected.map(canonicalRow)
  if (left.length !== right.length) return false
  if (ordered) return left.every((row, index) => row === right[index])
  left.sort()
  right.sort()
  return left.every((row, index) => row === right[index])
}

function describeError(error: unknown): string {
  if (error instanceof SemanticError) return `${error.code}: ${error.message}`
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Run the executable portion of the golden suite. A case passes only when the
 * planner, semantic compiler, SQL execution, and row comparison all agree.
 */
export async function runEval(options: RunEvalOptions): Promise<EvalReport> {
  const { body, cases, source, planner, now } = options
  const results: EvalCaseResult[] = []

  for (const testCase of cases) {
    try {
      // A planner can be custom code. Give it a copy per case so it cannot
      // mutate the body that is later compiled or compared against another case.
      const planned = await planner.plan({
        question: testCase.question,
        ontology: structuredClone(body),
        now,
      })
      const expectsClarification = testCase.expectClarification === true
      if (!planned.ok) {
        const acceptedCode =
          !testCase.acceptableCodes ||
          testCase.acceptableCodes.length === 0 ||
          testCase.acceptableCodes.includes(planned.issue.code)
        results.push(
          expectsClarification && acceptedCode
            ? { id: testCase.id, passed: true }
            : {
                id: testCase.id,
                passed: false,
                detail: `${planned.issue.code}: ${planned.issue.message}`,
              },
        )
        continue
      }
      if (expectsClarification) {
        results.push({
          id: testCase.id,
          passed: false,
          detail: 'Expected a clarification, but the planner returned a plan.',
        })
        continue
      }
      const compiled = compileQuery(body, planned.plan)
      const rows = source.run(compiled.sql, compiled.params)
      const expected = testCase.expected ?? []
      const passed = compareRows(rows, expected, planned.plan.orderBy !== undefined)
      results.push(
        passed
          ? { id: testCase.id, passed: true }
          : {
              id: testCase.id,
              passed: false,
              detail: `Rows differ. Actual: ${JSON.stringify(rows)} Expected: ${JSON.stringify(expected)}`,
            },
      )
    } catch (error) {
      results.push({ id: testCase.id, passed: false, detail: describeError(error) })
    }
  }

  return {
    total: results.length,
    passed: results.filter((result) => result.passed).length,
    results,
  }
}
