import assert from 'node:assert/strict'
import test from 'node:test'
import type { AskResult } from '../src/domain/agent.ts'
import { evaluateHoldout, parseHoldoutSet } from '../src/engine/holdout.ts'

function answered(question: string, revenue: number): AskResult {
  return {
    status: 'answered',
    question,
    ontologyVersion: 'v1',
    plan: { metric: 'revenue' },
    sql: 'SELECT 1',
    params: [],
    columns: [{ ref: 'revenue', label: '订单金额', kind: 'metric' }],
    rows: [{ revenue }],
    latencyMs: 1,
  }
}

test('holdout files are validated and scored into an aggregate-only report', async () => {
  const parsed = parseHoldoutSet(
    JSON.stringify({
      name: 'unit-holdout',
      version: '1',
      createdAt: '2026-12-16',
      cases: [
        { id: 'rows-ok', question: '问题 A', category: 'aggregate', expected: [{ revenue: 10 }] },
        { id: 'rows-wrong', question: '问题 B', category: 'aggregate', expected: [{ revenue: 99 }] },
        {
          id: 'clarify-ok',
          question: '问题 C',
          category: 'unanswerable',
          expectClarification: true,
          acceptableCodes: ['NO_METRIC'],
        },
        {
          id: 'clarify-wrong',
          question: '问题 D',
          category: 'unanswerable',
          expectClarification: true,
          acceptableCodes: ['AMBIGUOUS_METRIC'],
        },
        {
          id: 'clarify-answered',
          question: '问题 E',
          category: 'unanswerable',
          expectClarification: true,
        },
        { id: 'throws', question: '问题 F', category: 'aggregate', expected: [{ revenue: 1 }] },
      ],
    }),
  )
  assert.equal(parsed.cases.length, 6)
  assert.equal(parsed.cases[0]!.expected?.[0]!.revenue, 10)

  const evaluation = await evaluateHoldout(parsed.cases, async (question) => {
    if (question === '问题 A') return answered(question, 10)
    if (question === '问题 B') return answered(question, 10)
    if (question === '问题 C') {
      return {
        status: 'needs-clarification',
        question,
        code: 'NO_METRIC',
        message: '没有匹配的指标。',
        latencyMs: 1,
      }
    }
    if (question === '问题 D') {
      return {
        status: 'needs-clarification',
        question,
        code: 'NO_METRIC',
        message: '没有匹配的指标。',
        latencyMs: 1,
      }
    }
    if (question === '问题 E') return answered(question, 10)
    throw new Error('planner crashed')
  })

  assert.deepEqual(evaluation.summary, {
    total: 6,
    passed: 2,
    answerable: { total: 3, passed: 1 },
    clarification: { total: 3, passed: 1 },
    errors: 1,
    byCategory: {
      aggregate: { total: 3, passed: 1 },
      unanswerable: { total: 3, passed: 1 },
    },
  })
  assert.equal(evaluation.outcomes.find((outcome) => outcome.id === 'rows-wrong')?.reason, 'ROWS_DIFFER')
  assert.equal(evaluation.outcomes.find((outcome) => outcome.id === 'clarify-wrong')?.reason, 'CLARIFICATION_CODE_MISMATCH')
  assert.equal(evaluation.outcomes.find((outcome) => outcome.id === 'clarify-answered')?.reason, 'ANSWERED_UNANSWERABLE')
  assert.equal(evaluation.outcomes.find((outcome) => outcome.id === 'throws')?.reason, 'THREW')
})

test('holdout validation rejects ambiguous or malformed cases before any run', () => {
  const base = { name: 'invalid-holdout', version: '1' }
  const invalid = (cases: unknown[]) => () => parseHoldoutSet(JSON.stringify({ ...base, cases }))
  assert.throws(
    invalid([{ id: 'both', question: 'q', expected: [], expectClarification: true }]),
    /both expected and expectClarification/,
  )
  assert.throws(invalid([{ id: 'empty', question: 'q' }]), /needs expected rows or expectClarification/)
  assert.throws(
    invalid([
      { id: 'same', question: 'q1', expected: [] },
      { id: 'same', question: 'q2', expected: [] },
    ]),
    /Duplicate holdout case id/,
  )
  assert.throws(
    invalid([{ id: 'bad-code', question: 'q', expectClarification: true, acceptableCodes: ['DROP_TABLE'] }]),
    /invalid acceptableCodes/,
  )
  assert.throws(() => parseHoldoutSet('not json'), /not valid JSON/)
  assert.throws(() => parseHoldoutSet(JSON.stringify({ ...base, cases: [] })), /non-empty array/)
})
