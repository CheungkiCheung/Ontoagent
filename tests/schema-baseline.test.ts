import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SqliteSource } from '../src/adapters/sqlite-source.ts'
import type { SourceSnapshot } from '../src/domain/source.ts'
import {
  BASELINE_PROMPT_VERSION,
  SchemaBaseline,
  buildSchemaPrompt,
  compareExpectedRows,
  judgeCase,
  validateReadOnlySql,
} from '../src/eval/schema-baseline.ts'
import {
  parsePhase4QuestionSet,
  runPhase4Comparison,
  type Phase4ArmRunner,
  type Phase4Usage,
} from '../src/eval/phase4-runner.ts'

function createTinyDatabase(): { dir: string; databasePath: string; snapshot: SourceSnapshot } {
  const dir = mkdtempSync(join(tmpdir(), 'ontoagent-phase4-test-'))
  const databasePath = join(dir, 'tiny.sqlite')
  const db = new DatabaseSync(databasePath)
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER,
      amount REAL NOT NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );
    INSERT INTO customers (id, name) VALUES (1, 'Ada'), (2, 'Grace');
    INSERT INTO orders (id, customer_id, amount) VALUES
      (1, 1, 1.5), (2, 1, 2.25), (3, 2, 0.1), (4, NULL, 0.2);
  `)
  db.close()
  const source = new SqliteSource(databasePath)
  const snapshot = source.snapshot()
  source.close()
  return { dir, databasePath, snapshot }
}

function completion(content: unknown, usage: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'deepseek-v4-pro',
    choices: [
      {
        finish_reason: 'stop',
        message: { content: typeof content === 'string' ? content : JSON.stringify(content) },
      },
    ],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 10,
      ...usage,
    },
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const TEST_USAGE: Phase4Usage = {
  promptTokens: 3,
  completionTokens: 2,
  totalTokens: 5,
  cachedPromptTokens: 1,
}

test('SQL validation accepts one SELECT or WITH ... SELECT and rejects writes and tricks', () => {
  const accepted = [
    'SELECT 1',
    'select id, amount from orders where amount > 1 order by amount desc limit 3;',
    'WITH x AS (SELECT 1 AS a) SELECT a FROM x',
    'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 3) SELECT x FROM cnt',
    "SELECT replace(name, 'a', 'b') FROM customers",
    "SELECT 'DROP TABLE customers; --' AS text",
    'SELECT "delete" FROM orders',
  ]
  for (const sql of accepted) {
    assert.equal(validateReadOnlySql(sql).ok, true, sql)
  }

  const rejected = [
    'PRAGMA table_info(customers)',
    "ATTACH DATABASE ':memory:' AS other",
    'DETACH DATABASE other',
    "DELETE FROM customers",
    "UPDATE customers SET name = 'x'",
    "INSERT INTO customers (id, name) VALUES (3, 'x')",
    'DROP TABLE customers',
    'CREATE TABLE extra (id INTEGER)',
    'SELECT 1; DELETE FROM customers',
    'SELECT 1; SELECT 2',
    'WITH x AS (SELECT 1) DELETE FROM customers',
    "WITH x AS (SELECT 1) REPLACE INTO customers (id, name) VALUES (3, 'x')",
    "SELECT load_extension('x')",
    "SELECT * FROM pragma_table_info('customers')",
    'SELECT 1 -- trailing comment',
    'SELECT 1 /* block comment */',
    'SELECT 1 /*;*/; DELETE FROM customers',
    'SELECT 1; -- comment after the semicolon',
    'SEL/**/ECT 1',
    '',
    '   ',
    'SELECT 1;;',
    'WITH x AS (SELECT 1) VALUES (1)',
    'EXPLAIN SELECT 1',
    'VACUUM',
  ]
  for (const sql of rejected) {
    assert.equal(validateReadOnlySql(sql).ok, false, sql)
  }
})

test('value comparison ignores aliases but enforces column count/order, row order and rounding', () => {
  assert.equal(compareExpectedRows([{ total: 1, label: 'a' }], [{ amount: 1, name: 'a' }], false), true)
  assert.equal(compareExpectedRows([{ label: 'a', total: 1 }], [{ amount: 1, name: 'a' }], false), false)
  assert.equal(compareExpectedRows([{ a: 1 }], [{ a: 1, b: 2 }], false), false)
  assert.equal(compareExpectedRows([], [], false), true)
  assert.equal(compareExpectedRows([{ a: 1 }], [], false), false)

  const actual = [{ n: 1 }, { n: 2 }, { n: 1 }]
  const reordered = [{ x: 2 }, { x: 1 }, { x: 1 }]
  assert.equal(compareExpectedRows(actual, reordered, false), true)
  assert.equal(compareExpectedRows(actual, reordered, true), false)
  assert.equal(compareExpectedRows([{ n: 1 }, { n: 2 }], [{ x: 1 }, { x: 1 }], false), false)

  assert.equal(
    compareExpectedRows(
      [{ gross: 0.1 + 0.2, count: 2 }],
      [{ total: 0.3, lines: 2 }],
      false,
    ),
    true,
  )
  assert.equal(compareExpectedRows([{ v: 1.2345674 }], [{ v: 1.234567 }], false), true)
  assert.equal(compareExpectedRows([{ v: 1.2345676 }], [{ v: 1.234567 }], false), false)
  assert.equal(compareExpectedRows([{ v: 1 }], [{ v: '1' }], false), false)
})

test('clarification scoring accepts only clarification and records SQL as wrong even if it failed', () => {
  assert.equal(judgeCase({ expectClarification: true }, { kind: 'clarification' }).outcome, 'correct')
  assert.equal(
    judgeCase({ expectClarification: true }, { kind: 'sql', executed: true, rows: [] }).outcome,
    'wrong',
  )
  assert.equal(
    judgeCase({ expectClarification: true }, { kind: 'sql', executed: false }).outcome,
    'wrong',
  )
  assert.equal(judgeCase({ expectClarification: true }, { kind: 'error' }).outcome, 'error')
  assert.equal(judgeCase({ expected: [{ v: 1 }] }, { kind: 'clarification' }).outcome, 'wrong')
  assert.equal(
    judgeCase({ expected: [{ v: 1 }] }, { kind: 'sql', executed: false }).outcome,
    'error',
  )
  assert.equal(
    judgeCase({ expected: [{ v: 1 }] }, { kind: 'sql', executed: true, rows: [{ n: 1 }] }).outcome,
    'correct',
  )
  assert.equal(
    judgeCase({ expected: [{ v: 1 }], orderSensitive: true }, {
      kind: 'sql',
      executed: true,
      rows: [{ n: 1 }],
    }).outcome,
    'correct',
  )
})

test('schema prompt has schema and FK information but no ontology vocabulary', () => {
  const snapshot: SourceSnapshot = {
    sourceId: 'test',
    dialect: 'sqlite',
    capturedAt: '2026-01-01T00:00:00.000Z',
    tables: [
      {
        name: 'orders',
        rowCount: 2,
        primaryKeyColumns: ['id'],
        columns: [
          { name: 'id', declaredType: 'INTEGER', nullable: false, primaryKey: true },
          {
            name: 'customer_id',
            declaredType: 'INTEGER',
            nullable: true,
            references: { table: 'customers', column: 'id' },
          },
          { name: 'total_cents', declaredType: 'INTEGER', nullable: false },
        ],
      },
      {
        name: 'customers',
        rowCount: 1,
        primaryKeyColumns: ['id'],
        columns: [
          { name: 'id', declaredType: 'INTEGER', nullable: false, primaryKey: true },
          {
            name: 'full_name',
            declaredType: 'TEXT',
            nullable: true,
            distinctValues: ['net_revenue', 'synonym', 'marketplace'],
          },
        ],
      },
    ],
  }
  const sampleRows = {
    orders: [
      { id: 1, customer_id: 1, total_cents: 1234 },
      { id: 2, customer_id: null, total_cents: 0 },
    ],
    customers: [{ id: 1, full_name: 'Ada' }],
  }
  const prompt = buildSchemaPrompt(snapshot, sampleRows, 'SECRET QUESTION TEXT')
  const system = prompt.system
  assert.match(system, /"orders"/)
  assert.match(system, /"customer_id"/)
  assert.match(system, /"declared_type": "INTEGER"/)
  assert.match(system, /"primary_key": \[/)
  assert.match(system, /"foreign_keys"/)
  assert.match(system, /"references"/)
  assert.match(system, /"table": "customers"/)
  assert.match(system, /sample_rows/)
  assert.ok(system.includes('"kind":"sql"'))
  assert.ok(system.includes('"kind":"clarification"'))
  assert.ok(system.includes(BASELINE_PROMPT_VERSION))
  assert.ok(prompt.user.includes('SECRET QUESTION TEXT'))
  assert.equal(/synonym/i.test(system), false)
  assert.equal(system.includes('net_revenue'), false)
  assert.equal(system.includes('marketplace'), false)
  assert.equal(system.includes('distinct'), false)
})

test('schema baseline executes validated SQL read-only and reports usage and attempt diagnostics', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const captured: Array<{ url: string; body: Record<string, unknown> }> = []
  const baseline = new SchemaBaseline({
    apiKey: 'sk-test-secret-marker',
    baseUrl: 'https://deepseek.test/',
    model: 'deepseek-v4-pro',
    databasePath: fixture.databasePath,
    timeoutMs: 5_000,
    maxAttempts: 2,
    retryDelayMs: 0,
    fetch: async (input, init) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      return jsonResponse(
        completion({
          kind: 'sql',
          sql: 'SELECT id, amount FROM orders ORDER BY amount LIMIT 2',
        }),
      )
    },
  })
  t.after(() => baseline.close())

  const sampleRows = baseline.sampleRows(fixture.snapshot)
  assert.equal(sampleRows.orders!.length, 3)
  assert.equal(sampleRows.customers!.length, 2)
  const call = await baseline.call({ question: 'Q', snapshot: fixture.snapshot, sampleRows })
  assert.equal(captured.length, 1)
  assert.equal(captured[0]!.url, 'https://deepseek.test/chat/completions')
  const body = captured[0]!.body
  assert.equal(body.model, 'deepseek-v4-pro')
  assert.equal(body.temperature, 0)
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.deepEqual(body.response_format, { type: 'json_object' })
  assert.equal(body.max_tokens, 1200)
  const messages = body.messages as Array<{ role: string; content: string }>
  assert.equal(messages[0]!.role, 'system')
  assert.equal(messages[1]!.role, 'user')
  assert.ok(messages[0]!.content.includes('"orders"'))
  assert.ok(messages[0]!.content.includes('foreign_keys'))
  assert.equal(/synonym/i.test(messages[0]!.content), false)

  assert.equal(call.attempts, 1)
  assert.equal(call.parsedAnswer?.kind, 'sql')
  assert.equal(call.execution?.validated, true)
  assert.equal(call.execution?.executed, true)
  assert.deepEqual(call.execution?.rows, [
    { id: 3, amount: 0.1 },
    { id: 4, amount: 0.2 },
  ])
  assert.equal(call.usage.promptTokens, 100)
  assert.equal(call.usage.completionTokens, 20)
  assert.equal(call.usage.totalTokens, 120)
  assert.equal(call.usage.cachedPromptTokens, 10)
  assert.equal(call.error, null)
  assert.equal(call.errorCode, null)
  assert.ok(call.latencyMs >= 0)
  assert.ok(call.apiLatencyMs >= 0)
})

test('invalid JSON retries, returns structured diagnostics, and rejected SQL is not retried', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))

  let invalidCalls = 0
  const invalid = new SchemaBaseline({
    apiKey: 'sk-test-secret-marker',
    databasePath: fixture.databasePath,
    maxAttempts: 2,
    retryDelayMs: 0,
    fetch: async () => {
      invalidCalls++
      return jsonResponse(completion('this is not JSON'))
    },
  })
  t.after(() => invalid.close())
  const invalidSampleRows = invalid.sampleRows(fixture.snapshot)
  const failed = await invalid.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: invalidSampleRows,
  })
  assert.equal(invalidCalls, 2)
  assert.equal(failed.parsedAnswer, null)
  assert.equal(failed.attempts, 2)
  assert.equal(failed.errorCode, 'protocol')
  assert.notEqual(failed.error, null)
  assert.equal(failed.execution, null)
  assert.equal(failed.usage.promptTokens, 200)
  assert.equal(failed.usage.totalTokens, 240)
  assert.equal(JSON.stringify(failed).includes('sk-test-secret-marker'), false)

  let rejectedCalls = 0
  const rejected = new SchemaBaseline({
    apiKey: 'sk-test-secret-marker',
    databasePath: fixture.databasePath,
    maxAttempts: 2,
    retryDelayMs: 0,
    fetch: async () => {
      rejectedCalls++
      return jsonResponse(completion({ kind: 'sql', sql: 'DELETE FROM orders' }))
    },
  })
  t.after(() => rejected.close())
  const rejectedSampleRows = rejected.sampleRows(fixture.snapshot)
  const rejectedCall = await rejected.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: rejectedSampleRows,
  })
  assert.equal(rejectedCalls, 1)
  assert.equal(rejectedCall.attempts, 1)
  assert.equal(rejectedCall.parsedAnswer?.kind, 'sql')
  assert.equal(rejectedCall.execution?.validated, false)
  assert.equal(rejectedCall.execution?.executed, false)
  assert.equal(rejectedCall.error, null)
})

test('question set validation enforces 18 cases (12 answerable, 6 clarification) unless relaxed', () => {
  const cases = [
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `a${index + 1}`,
      question: `answerable ${index + 1}`,
      category: 'aggregate',
      difficulty: 'easy',
      expected: [{ value: index }],
    })),
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `c${index + 1}`,
      question: `clarify ${index + 1}`,
      category: 'missing',
      difficulty: 'easy',
      expectClarification: true,
    })),
  ]
  const parsed = parsePhase4QuestionSet(JSON.stringify({ name: 'tiny', version: '1', cases }))
  assert.equal(parsed.cases.length, 18)
  assert.equal(parsed.cases.filter((item) => item.expectClarification === true).length, 6)

  const smaller = JSON.stringify({ name: 'tiny', version: '1', cases: cases.slice(0, 3) })
  assert.throws(() => parsePhase4QuestionSet(smaller), /18 cases/)
  assert.equal(
    parsePhase4QuestionSet(smaller, { allowAnyCount: true }).cases.length,
    3,
  )
  assert.throws(
    () =>
      parsePhase4QuestionSet(
        JSON.stringify({
          name: 'tiny',
          version: '1',
          cases: [
            {
              id: 'x1',
              question: 'x',
              category: 'x',
              difficulty: 'x',
              expected: [{ v: 1 }],
              expectClarification: true,
            },
          ],
        }),
        { allowAnyCount: true },
      ),
    /both expected and expectClarification/,
  )
  assert.throws(
    () =>
      parsePhase4QuestionSet(
        JSON.stringify({
          name: 'tiny',
          version: '1',
          cases: [
            {
              id: 'x1',
              question: 'x',
              category: 'x',
              difficulty: 'x',
              expected: [
                { a: 1, b: 2 },
                { b: 2, a: 1 },
              ],
            },
          ],
        }),
        { allowAnyCount: true },
      ),
    /column order/,
  )
})

test('runComparison alternates arms, scores both arms, and keeps question text out of results', async () => {
  const questionSet = parsePhase4QuestionSet(
    JSON.stringify({
      name: 'mini',
      version: '1',
      cases: [
        {
          id: 'a1',
          question: 'SECRET ANSWERABLE QUESTION',
          category: 'aggregate',
          difficulty: 'easy',
          expected: [{ value: 1 }],
          orderSensitive: false,
        },
        {
          id: 'c1',
          question: 'SECRET CLARIFICATION QUESTION',
          category: 'missing',
          difficulty: 'easy',
          expectClarification: true,
        },
      ],
    }),
    { allowAnyCount: true },
  )
  const order: string[] = []
  const treatment: Phase4ArmRunner = async ({ testCase, trial }) => {
    order.push(`T:${testCase.id}:${trial}`)
    if (testCase.id === 'a1') {
      return {
        kind: 'sql',
        executed: true,
        rows: [{ answer: 1 }],
        status: 'answered',
        ontologyVersion: 'v7',
        attempts: 1,
        usage: TEST_USAGE,
        sql: 'SELECT 1 AS answer',
      }
    }
    return {
      kind: 'clarification',
      status: 'needs-clarification',
      ontologyVersion: 'v7',
      attempts: 1,
      usage: TEST_USAGE,
      detail: 'NO_METRIC',
    }
  }
  const baseline: Phase4ArmRunner = async ({ testCase, trial }) => {
    order.push(`B:${testCase.id}:${trial}`)
    if (testCase.id === 'a1') {
      return {
        kind: 'sql',
        executed: true,
        rows: [{ answer: 2 }],
        attempts: 1,
        usage: TEST_USAGE,
        sql: 'SELECT 2 AS answer',
      }
    }
    return {
      kind: 'sql',
      executed: true,
      rows: [],
      attempts: 1,
      usage: TEST_USAGE,
      sql: 'SELECT 1',
    }
  }

  const comparison = await runPhase4Comparison({
    cases: questionSet.cases,
    trials: 2,
    treatment,
    baseline,
    includeSql: false,
  })
  assert.deepEqual(order, [
    'T:a1:1',
    'B:a1:1',
    'T:c1:1',
    'B:c1:1',
    'B:a1:2',
    'T:a1:2',
    'B:c1:2',
    'T:c1:2',
  ])
  const { treatment: treatmentSummary, baseline: baselineSummary, paired } = comparison.summary
  assert.deepEqual(treatmentSummary.answerable, { passed: 2, total: 2, rate: 1 })
  assert.deepEqual(treatmentSummary.clarification, { passed: 2, total: 2, rate: 1 })
  assert.deepEqual(treatmentSummary.overall, { passed: 4, total: 4, rate: 1 })
  assert.equal(treatmentSummary.wrongAnswers.count, 0)
  assert.equal(treatmentSummary.errors.count, 0)
  assert.equal(baselineSummary.answerable.passed, 0)
  assert.equal(baselineSummary.clarification.passed, 0)
  assert.equal(baselineSummary.overall.passed, 0)
  assert.equal(baselineSummary.wrongAnswers.count, 4)
  assert.equal(baselineSummary.errors.count, 0)
  assert.equal(paired.answerable.deltaPercentagePoints, 100)
  assert.equal(paired.clarification.deltaPercentagePoints, 100)
  assert.deepEqual(paired.outcomes, {
    bothCorrect: 0,
    treatmentOnlyCorrect: 4,
    baselineOnlyCorrect: 0,
    neitherCorrect: 0,
  })
  assert.deepEqual(treatmentSummary.perTrialAnswerable, [
    { trial: 1, passed: 1, total: 1 },
    { trial: 2, passed: 1, total: 1 },
  ])
  assert.deepEqual(baselineSummary.perTrialAnswerable, [
    { trial: 1, passed: 0, total: 1 },
    { trial: 2, passed: 0, total: 1 },
  ])
  assert.equal(treatmentSummary.tokens.promptTokens, 12)
  assert.equal(treatmentSummary.tokens.completionTokens, 8)
  assert.equal(treatmentSummary.tokens.cachedPromptTokens, 4)
  assert.equal(treatmentSummary.attempts.total, 4)
  assert.equal(comparison.results.every((result) => result.sql === undefined), true)
  assert.equal(comparison.results.every((result) => result.attempts === 1), true)
  assert.equal(
    comparison.results.every((result) => typeof result.latencyMs === 'number' && result.latencyMs >= 0),
    true,
  )
  const treatmentAnswerable = comparison.results.find(
    (result) => result.arm === 'treatment' && result.caseId === 'a1',
  )!
  assert.equal(treatmentAnswerable.status, 'answered')
  assert.equal(treatmentAnswerable.ontologyVersion, 'v7')
  const baselineAnswerable = comparison.results.find(
    (result) => result.arm === 'baseline' && result.caseId === 'a1',
  )!
  assert.equal(baselineAnswerable.sqlExecuted, true)
  assert.ok(baselineAnswerable.detail?.includes('rows-differ'))
  const baselineClarification = comparison.results.find(
    (result) => result.arm === 'baseline' && result.caseId === 'c1',
  )!
  assert.equal(baselineClarification.outcome, 'wrong')
  assert.ok(baselineClarification.detail?.includes('sql-on-clarification'))
  assert.equal(JSON.stringify(comparison).includes('SECRET'), false)
})
