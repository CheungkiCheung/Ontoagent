import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SqliteSource } from '../src/adapters/sqlite-source.ts'
import type { SourceSnapshot } from '../src/domain/source.ts'
import {
  EXPLORATION_MAX_MODEL_TURNS,
  EXPLORATION_MAX_QUERIES,
  EXPLORATION_RESULT_PREVIEW_ROWS,
  SCHEMA_EXPLORATION_PROMPT_VERSION,
  SchemaExplorationBaseline,
  buildSchemaExplorationPrompt,
  parseSchemaExplorationAnswer,
} from '../src/eval/schema-exploration-baseline.ts'
import {
  runPhase4Comparison,
  type Phase4ArmRunner,
  type Phase4Usage,
} from '../src/eval/phase4-runner.ts'
import { parseCli } from '../scripts/phase4-compare.ts'

const TEST_USAGE: Phase4Usage = {
  promptTokens: 3,
  completionTokens: 2,
  totalTokens: 5,
  cachedPromptTokens: 1,
}

interface CapturedRequest {
  url: string
  body: Record<string, unknown>
}

function createTinyDatabase(): { dir: string; databasePath: string; snapshot: SourceSnapshot } {
  const dir = mkdtempSync(join(tmpdir(), 'ontoagent-phase4-explore-test-'))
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

function messagesAt(captured: CapturedRequest[], index: number): Array<{ role: string; content: string }> {
  return captured[index]!.body.messages as Array<{ role: string; content: string }>
}

function scriptedBaseline(
  fixture: { databasePath: string },
  replies: unknown[],
  options: { maxAttempts?: number } = {},
): {
  client: SchemaExplorationBaseline
  captured: CapturedRequest[]
  calls: () => number
} {
  const captured: CapturedRequest[] = []
  let next = 0
  const client = new SchemaExplorationBaseline({
    apiKey: 'sk-test-secret-marker',
    baseUrl: 'https://deepseek.test/',
    model: 'deepseek-v4-pro',
    databasePath: fixture.databasePath,
    timeoutMs: 5_000,
    maxAttempts: options.maxAttempts ?? 2,
    retryDelayMs: 0,
    fetch: async (input, init) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      if (next >= replies.length) throw new Error('Unexpected extra model API call')
      return jsonResponse(completion(replies[next++]))
    },
  })
  return { client, captured, calls: () => next }
}

test('exploration prompt explains all three kinds, budget, schema metadata and no ontology terms', () => {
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
  const prompt = buildSchemaExplorationPrompt(snapshot, sampleRows, 'SECRET QUESTION TEXT')
  const system = prompt.system

  assert.ok(system.includes('"kind":"query"'))
  assert.ok(system.includes('"kind":"sql"'))
  assert.ok(system.includes('"kind":"clarification"'))
  assert.ok(system.includes(SCHEMA_EXPLORATION_PROMPT_VERSION))
  assert.ok(system.includes('at most 4 "query" responses'))
  assert.ok(system.includes('at most 30 rows'))
  assert.ok(system.includes('at most 5 model turns'))
  assert.match(system, /"orders"/)
  assert.match(system, /"customer_id"/)
  assert.match(system, /"declared_type": "INTEGER"/)
  assert.match(system, /"primary_key": \[/)
  assert.match(system, /"foreign_keys"/)
  assert.match(system, /"references"/)
  assert.match(system, /"row_count": 2/)
  assert.match(system, /sample_rows/)
  assert.equal(/synonym|metric|ontology|net_revenue|marketplace|distinct/i.test(system), false)
  assert.ok(prompt.user.includes('SECRET QUESTION TEXT'))
  assert.ok(prompt.user.includes('Exploration queries remaining: 4 of 4.'))

  const finalOnly = buildSchemaExplorationPrompt(snapshot, sampleRows, 'SECRET QUESTION TEXT', {
    queriesUsed: 4,
  })
  assert.match(finalOnly.user, /Exploration query budget is exhausted/)
  assert.match(finalOnly.user, /ONLY a final "sql" or "clarification" JSON object is allowed/)
  assert.match(finalOnly.user, /"query" response is a protocol error/)

  assert.deepEqual(parseSchemaExplorationAnswer('{"kind":"query","sql":" SELECT 1 "}'), {
    kind: 'query',
    sql: 'SELECT 1',
  })
  assert.throws(
    () => parseSchemaExplorationAnswer('{"kind":"query","sql":""}'),
    /query\.sql must be a non-empty string/,
  )
  assert.throws(() => parseSchemaExplorationAnswer('{"kind":"explore"}'), /kind/)
})

test('four exploration queries followed by one final answer aggregate turns, usage and attempts', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const query = { kind: 'query', sql: 'SELECT id, amount FROM orders ORDER BY id' }
  const final = { kind: 'sql', sql: 'SELECT COUNT(*) AS n FROM orders' }
  const { client, captured } = scriptedBaseline(fixture, [query, query, query, query, final])
  t.after(() => client.close())
  const sampleRows = client.sampleRows(fixture.snapshot)
  const call = await client.call({
    question: 'SECRET QUESTION TEXT',
    snapshot: fixture.snapshot,
    sampleRows,
  })

  assert.equal(captured.length, 5)
  assert.equal(call.attempts, 5)
  assert.equal(call.turns, EXPLORATION_MAX_MODEL_TURNS)
  assert.equal(call.explorationQueries, EXPLORATION_MAX_QUERIES)
  assert.equal(call.parsedAnswer?.kind, 'sql')
  assert.equal(call.execution?.executed, true)
  assert.deepEqual(call.execution?.rows, [{ n: 4 }])
  assert.equal(call.error, null)
  assert.equal(call.errorCode, null)
  assert.equal(call.usage.promptTokens, 500)
  assert.equal(call.usage.completionTokens, 100)
  assert.equal(call.usage.totalTokens, 600)
  assert.equal(call.usage.cachedPromptTokens, 50)
  assert.equal(call.turnTraces.length, 5)
  assert.deepEqual(
    call.turnTraces.map((trace) => trace.kind),
    ['query', 'query', 'query', 'query', 'sql'],
  )
  assert.deepEqual(
    call.turnTraces.map((trace) => trace.explorationQueriesRemaining),
    [3, 2, 1, 0, 0],
  )
  assert.equal(
    call.turnTraces.every(
      (trace) =>
        trace.attempts === 1 &&
        trace.latencyMs >= 0 &&
        trace.apiLatencyMs >= 0 &&
        trace.latencyMs >= trace.apiLatencyMs,
    ),
    true,
  )
  assert.equal(call.turnTraces[0]!.usage.promptTokens, 100)
  assert.equal(call.turnTraces[0]!.totalRowCount, 4)
  assert.equal(call.turnTraces[0]!.previewRowCount, 4)
  assert.equal(JSON.stringify(call).includes('SECRET QUESTION TEXT'), false)
  assert.equal(JSON.stringify(call).includes('SELECT id'), false)

  const firstBody = captured[0]!.body
  assert.equal(captured[0]!.url, 'https://deepseek.test/chat/completions')
  assert.equal(firstBody.model, 'deepseek-v4-pro')
  assert.equal(firstBody.temperature, 0)
  assert.deepEqual(firstBody.thinking, { type: 'disabled' })
  assert.deepEqual(firstBody.response_format, { type: 'json_object' })
  assert.equal(firstBody.max_tokens, 1200)
  assert.equal(firstBody.stream, false)
  const firstMessages = messagesAt(captured, 0)
  assert.equal(firstMessages.length, 2)
  assert.equal(firstMessages[0]!.role, 'system')
  assert.equal(firstMessages[1]!.role, 'user')
  assert.ok(firstMessages[0]!.content.includes('"kind":"query"'))
  assert.equal(/synonym|metric|ontology/i.test(firstMessages[0]!.content), false)

  const feedback = messagesAt(captured, 1).at(-1)!.content
  assert.match(feedback, /Total row count: 4\./)
  assert.match(feedback, /Preview rows returned: 4/)
  assert.match(feedback, /remaining: 3/)
  const lastPrompt = messagesAt(captured, 4).at(-1)!.content
  assert.match(lastPrompt, /Exploration query budget is exhausted/)
  assert.match(lastPrompt, /ONLY a final "sql" or "clarification"/)
  assert.match(lastPrompt, /0 remaining/)
})

test('exploration feedback previews at most 30 rows and includes the total row count', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const { client, captured } = scriptedBaseline(fixture, [
    {
      kind: 'query',
      sql: 'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 35) SELECT x FROM cnt ORDER BY x',
    },
    { kind: 'sql', sql: 'SELECT 35 AS n' },
  ])
  t.after(() => client.close())
  const call = await client.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: client.sampleRows(fixture.snapshot),
  })

  assert.equal(captured.length, 2)
  assert.equal(call.attempts, 2)
  assert.equal(call.explorationQueries, 1)
  assert.equal(call.turnTraces[0]!.totalRowCount, 35)
  assert.equal(call.turnTraces[0]!.previewRowCount, EXPLORATION_RESULT_PREVIEW_ROWS)
  const feedback = messagesAt(captured, 1).at(-1)!.content
  assert.match(feedback, /Total row count: 35\./)
  assert.match(feedback, /Preview rows returned: 30 \(truncated to at most 30\)/)
  assert.match(feedback, /The preview was truncated\./)
  const marker = '- Rows preview JSON: '
  const rowLine = feedback.split('\n').find((line) => line.startsWith(marker))
  assert.ok(rowLine !== undefined)
  const rows = JSON.parse(rowLine.slice(marker.length)) as Array<{ x: number }>
  assert.equal(rows.length, 30)
  assert.equal(rows[0]!.x, 1)
  assert.equal(rows.at(-1)!.x, 30)
})

test('invalid, forbidden and execution-error exploration SQL each consume a query and feed back an error', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const { client, captured } = scriptedBaseline(fixture, [
    { kind: 'query', sql: 'DELETE FROM orders' },
    { kind: 'query', sql: 'SELECT definitely_missing_column FROM orders' },
    { kind: 'query', sql: 'SELECT 1; SELECT 2' },
    { kind: 'sql', sql: 'SELECT COUNT(*) AS n FROM orders' },
  ])
  t.after(() => client.close())
  const call = await client.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: client.sampleRows(fixture.snapshot),
  })

  assert.equal(captured.length, 4)
  assert.equal(call.attempts, 4)
  assert.equal(call.turns, 4)
  assert.equal(call.explorationQueries, 3)
  assert.equal(call.parsedAnswer?.kind, 'sql')
  assert.deepEqual(call.execution?.rows, [{ n: 4 }])
  assert.deepEqual(
    call.turnTraces.slice(0, 3).map((trace) => trace.queryOutcome),
    ['validation', 'execution', 'validation'],
  )

  const firstFeedback = messagesAt(captured, 1).at(-1)!.content
  assert.match(firstFeedback, /Status: error\. This exploration query still consumed one query\./)
  assert.match(firstFeedback, /Error category: validation\./)
  assert.match(firstFeedback, /remaining: 3/)
  const secondFeedback = messagesAt(captured, 2).at(-1)!.content
  assert.match(secondFeedback, /Error category: execution\./)
  assert.match(secondFeedback, /remaining: 2/)
  const thirdFeedback = messagesAt(captured, 3).at(-1)!.content
  assert.match(thirdFeedback, /Error category: validation\./)
  assert.match(thirdFeedback, /remaining: 1/)
})

test('a query after the four-query budget is exhausted is a protocol error with no extra loop', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const query = { kind: 'query', sql: 'SELECT 1 AS x' }
  const { client, captured } = scriptedBaseline(fixture, [query, query, query, query, query])
  t.after(() => client.close())
  const call = await client.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: client.sampleRows(fixture.snapshot),
  })

  assert.equal(captured.length, 5)
  assert.equal(call.attempts, 5)
  assert.equal(call.turns, EXPLORATION_MAX_MODEL_TURNS)
  assert.equal(call.explorationQueries, EXPLORATION_MAX_QUERIES)
  assert.equal(call.parsedAnswer, null)
  assert.equal(call.errorCode, 'protocol')
  assert.match(call.error ?? '', /budget is exhausted/)
  assert.equal(call.turnTraces.at(-1)!.kind, 'error')
  const finalTurnPrompt = messagesAt(captured, 4).at(-1)!.content
  assert.match(finalTurnPrompt, /ONLY a final "sql" or "clarification"/)
  assert.match(finalTurnPrompt, /0 remaining/)
})

test('invalid protocol output after exploration is exhausted errors after bounded retries', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const query = { kind: 'query', sql: 'SELECT 1 AS x' }
  const { client, captured } = scriptedBaseline(
    fixture,
    [query, query, query, query, 'not JSON', 'still not JSON'],
    { maxAttempts: 2 },
  )
  t.after(() => client.close())
  const call = await client.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: client.sampleRows(fixture.snapshot),
  })

  assert.equal(captured.length, 6)
  assert.equal(call.attempts, 6)
  assert.equal(call.turns, EXPLORATION_MAX_MODEL_TURNS)
  assert.equal(call.explorationQueries, EXPLORATION_MAX_QUERIES)
  assert.equal(call.parsedAnswer, null)
  assert.equal(call.errorCode, 'protocol')
  assert.equal(call.turnTraces.at(-1)!.attempts, 2)
  assert.equal(call.turnTraces.at(-1)!.kind, 'error')
})

test('protocol retries stay in one turn and do not consume an exploration query', async (t) => {
  const fixture = createTinyDatabase()
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
  const { client, captured } = scriptedBaseline(
    fixture,
    [
      'not JSON',
      { kind: 'query', sql: 'SELECT COUNT(*) AS n FROM orders' },
      { kind: 'sql', sql: 'SELECT COUNT(*) AS n FROM orders' },
    ],
    { maxAttempts: 2 },
  )
  t.after(() => client.close())
  const call = await client.call({
    question: 'Q',
    snapshot: fixture.snapshot,
    sampleRows: client.sampleRows(fixture.snapshot),
  })

  assert.equal(captured.length, 3)
  assert.equal(call.attempts, 3)
  assert.equal(call.turns, 2)
  assert.equal(call.explorationQueries, 1)
  assert.equal(call.usage.promptTokens, 300)
  assert.equal(call.usage.completionTokens, 60)
  assert.equal(call.usage.totalTokens, 360)
  assert.equal(call.usage.cachedPromptTokens, 30)
  assert.equal(call.turnTraces[0]!.attempts, 2)
  assert.equal(call.turnTraces[0]!.kind, 'query')
  assert.equal(call.turnTraces[0]!.explorationQueriesRemaining, 3)
  assert.equal(call.turnTraces[1]!.attempts, 1)
  assert.equal(messagesAt(captured, 1).length, messagesAt(captured, 0).length)
  assert.equal(call.parsedAnswer?.kind, 'sql')
})

test('runner carries exploration usage and aggregates it only when the baseline reports it', async () => {
  const cases = [
    {
      id: 'a1',
      question: 'SECRET QUESTION',
      category: 'aggregate',
      expected: [{ value: 1 }],
    },
  ]
  const treatment: Phase4ArmRunner = async () => ({
    kind: 'sql',
    executed: true,
    rows: [{ value: 1 }],
    attempts: 1,
    usage: TEST_USAGE,
  })
  const exploratoryBaseline: Phase4ArmRunner = async ({ trial }) => ({
    kind: 'sql',
    executed: true,
    rows: [{ value: 1 }],
    attempts: trial === 1 ? 2 : 3,
    usage: TEST_USAGE,
    explorationQueries: trial === 1 ? 2 : 4,
  })
  const exploratory = await runPhase4Comparison({
    cases,
    trials: 2,
    treatment,
    baseline: exploratoryBaseline,
  })
  assert.deepEqual(
    exploratory.results
      .filter((result) => result.arm === 'baseline')
      .map((result) => result.explorationQueries),
    [2, 4],
  )
  assert.deepEqual(exploratory.summary.baseline.explorationQueries, {
    total: 6,
    mean: 3,
    max: 4,
  })
  assert.equal(exploratory.summary.treatment.explorationQueries, undefined)
  assert.equal(exploratory.summary.baseline.attempts.total, 5)

  const schemaBaseline: Phase4ArmRunner = async () => ({
    kind: 'sql',
    executed: true,
    rows: [{ value: 1 }],
    attempts: 1,
    usage: TEST_USAGE,
  })
  const schemaOnly = await runPhase4Comparison({
    cases,
    trials: 1,
    treatment,
    baseline: schemaBaseline,
  })
  assert.equal(Object.hasOwn(schemaOnly.summary.baseline, 'explorationQueries'), false)
  assert.equal(schemaOnly.results.some((result) => result.explorationQueries !== undefined), false)
})

test('phase4-compare parses --baseline with schema as the default', () => {
  const defaulted = parseCli(['--out', 'report.json'])
  assert.equal(defaulted.baseline, 'schema')
  const exploratory = parseCli([
    '--split=holdout',
    '--trials=1',
    '--out=report.json',
    '--baseline=explore',
  ])
  assert.equal(exploratory.split, 'holdout')
  assert.equal(exploratory.trials, 1)
  assert.equal(exploratory.baseline, 'explore')
  assert.throws(
    () => parseCli(['--out=report.json', '--baseline=unknown']),
    /--baseline must be schema or explore/,
  )
  assert.throws(
    () => parseCli(['--out=report.json', '--baseline=schema', '--baseline=explore']),
    /Duplicate option: --baseline/,
  )
})
