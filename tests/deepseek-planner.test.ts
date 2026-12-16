import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEEPSEEK_PROMPT_VERSION,
  DeepSeekPlanner,
  DeepSeekPlannerError,
  DeepSeekPlannerProtocolError,
  deepSeekPlannerFromEnv,
  parseDeepSeekPlan,
  type DeepSeekPlannerTrace,
} from '../src/adapters/deepseek-planner.ts'
import { compareRows } from '../src/engine/evaluate.ts'
import { compileQuery } from '../src/engine/semantic-compiler.ts'
import { commerceCases } from '../src/examples/commerce.ts'
import { loadCommerceFixture, TEST_NOW } from './helpers.ts'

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

test('builds a grounded request, parses the plan, and executes it through the compiler', async (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())
  const captured: Array<{ url: string; body: Record<string, unknown> }> = []
  const answer = {
    kind: 'plan',
    plan: {
      metric: 'revenue',
      dimensions: ['customers.region'],
      filters: [
        { field: 'orders.orderedAt', op: 'gte', value: '2024-01-01' },
        { field: 'orders.orderedAt', op: 'lt', value: '2025-01-01' },
      ],
    },
  }
  const planner = new DeepSeekPlanner({
    apiKey: 'test-key',
    baseUrl: 'https://deepseek.test/',
    model: 'deepseek-v4-pro',
    fetch: async (input, init) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      return jsonResponse(completion(answer, { prompt_cache_hit_tokens: 60 }))
    },
  })

  const question = commerceCases[0]!.question
  const result = await planner.plan({ question, ontology: fixture.body, now: TEST_NOW })
  if (!result.ok) assert.fail(JSON.stringify(result))

  assert.equal(captured.length, 1)
  assert.equal(captured[0]!.url, 'https://deepseek.test/chat/completions')
  const body = captured[0]!.body
  assert.equal(body.model, 'deepseek-v4-pro')
  assert.deepEqual(body.response_format, { type: 'json_object' })
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.equal(body.temperature, 0)
  assert.equal(body.max_tokens, 1200)
  const messages = body.messages as Array<{ role: string; content: string }>
  assert.equal(messages[0]!.role, 'system')
  assert.match(messages[0]!.content, /Do not infer a synonym/)
  assert.ok(messages[0]!.content.includes(DEEPSEEK_PROMPT_VERSION))
  assert.ok(messages[0]!.content.includes('"revenue"'))
  assert.ok(messages[0]!.content.includes('"customers.region"'))
  assert.ok(messages[1]!.content.includes(question))
  assert.ok(messages[1]!.content.includes(TEST_NOW))

  const compiled = compileQuery(fixture.body, result.plan)
  const rows = fixture.source.run(compiled.sql, compiled.params)
  assert.equal(compareRows(rows, commerceCases[0]!.expected ?? [], false), true)
})

test('parses clarifications and rejects malformed planner output at the boundary', () => {
  const clarification = parseDeepSeekPlan(
    JSON.stringify({
      kind: 'clarify',
      code: 'NO_METRIC',
      message: '没有匹配的指标。',
      hint: '请确认指标名称。',
    }),
  )
  assert.deepEqual(clarification, {
    ok: false,
    issue: { code: 'NO_METRIC', message: '没有匹配的指标。', hint: '请确认指标名称。' },
  })

  assert.throws(
    () => parseDeepSeekPlan('this is not JSON'),
    (error: unknown) => error instanceof DeepSeekPlannerProtocolError,
  )
  assert.throws(
    () => parseDeepSeekPlan(JSON.stringify({ kind: 'plan', plan: { metric: 42 } })),
    (error: unknown) => error instanceof DeepSeekPlannerProtocolError,
  )
  assert.throws(
    () =>
      parseDeepSeekPlan(
        JSON.stringify({
          kind: 'plan',
          plan: {
            metric: 'revenue',
            filters: [{ field: 'orders.orderedAt', op: 'in', value: '2024-01-01' }],
          },
        }),
      ),
    (error: unknown) => error instanceof DeepSeekPlannerProtocolError,
  )
  assert.throws(
    () => parseDeepSeekPlan(JSON.stringify({ kind: 'unknown' })),
    (error: unknown) => error instanceof DeepSeekPlannerProtocolError,
  )
})

test('retries a retryable HTTP failure and records traces without the API key', async (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())
  const traces: DeepSeekPlannerTrace[] = []
  let calls = 0
  const planner = new DeepSeekPlanner({
    apiKey: 'sk-test-secret-marker',
    baseUrl: 'https://deepseek.test',
    maxAttempts: 2,
    retryDelayMs: 0,
    onTrace: (trace) => traces.push(trace),
    fetch: async () => {
      calls++
      if (calls === 1) return jsonResponse({ error: { message: 'temporary overload' } }, 503)
      return jsonResponse(completion({ kind: 'clarify', code: 'NO_METRIC', message: 'none' }))
    },
  })
  const result = await planner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW })
  assert.equal(result.ok, false)
  assert.equal(calls, 2)
  assert.equal(traces.length, 2)
  assert.equal(traces[0]!.ok, false)
  assert.equal(traces[0]!.httpStatus, 503)
  assert.equal(traces[1]!.ok, true)
  assert.equal(traces[1]!.outcome, 'clarify')
  assert.ok(traces[1]!.usage)
  assert.equal(traces.every((trace) => !JSON.stringify(trace).includes('sk-test-secret-marker')), true)
})

test('a non-retryable HTTP error is thrown without leaking the key, and missing env credit fails clearly', async (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())
  const key = 'sk-test-leak-check'
  const traces: DeepSeekPlannerTrace[] = []
  const planner = new DeepSeekPlanner({
    apiKey: key,
    baseUrl: 'https://deepseek.test',
    maxAttempts: 2,
    retryDelayMs: 0,
    onTrace: (trace) => traces.push(trace),
    fetch: async () => jsonResponse({ error: { message: `bad credential ${key}` } }, 401),
  })
  await assert.rejects(
    planner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW }),
    (error: unknown) =>
      error instanceof DeepSeekPlannerError &&
      error.status === 401 &&
      error.message.includes('401') &&
      error.message.includes('[REDACTED]') &&
      !error.message.includes(key),
  )
  assert.equal(traces.length, 1)
  assert.equal(traces[0]!.httpStatus, 401)
  assert.equal(JSON.stringify(traces).includes(key), false)
  assert.equal(traces[0]!.error?.includes('[REDACTED]'), true)
  assert.throws(() => deepSeekPlannerFromEnv({}), /DEEPSEEK_API_KEY/)

  const throwingPlanner = new DeepSeekPlanner({
    apiKey: key,
    maxAttempts: 1,
    fetch: async () => {
      throw new Error(`proxy echoed ${key}`)
    },
  })
  await assert.rejects(
    throwingPlanner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW }),
    (error: unknown) =>
      error instanceof DeepSeekPlannerError &&
      error.message.includes('[REDACTED]') &&
      !error.message.includes(key),
  )

  let thinkingBody: Record<string, unknown> | undefined
  const thinkingPlanner = deepSeekPlannerFromEnv(
    {
      DEEPSEEK_API_KEY: 'test-key',
      DEEPSEEK_THINKING: 'enabled',
      DEEPSEEK_EFFORT: 'max',
      DEEPSEEK_MAX_TOKENS: '2048',
      DEEPSEEK_MAX_ATTEMPTS: '1',
      DEEPSEEK_TIMEOUT_MS: '1000',
    },
    {
      fetch: async (_input, init) => {
        thinkingBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse(completion({ kind: 'clarify', code: 'NO_METRIC', message: 'none' }))
      },
    },
  )
  await thinkingPlanner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW })
  assert.deepEqual(thinkingBody?.thinking, { type: 'enabled' })
  assert.equal(thinkingBody?.reasoning_effort, 'max')
  assert.equal(thinkingBody?.max_tokens, 2048)
  assert.equal('temperature' in (thinkingBody ?? {}), false)

  let defaultThinkingBody: Record<string, unknown> | undefined
  const defaultThinkingPlanner = deepSeekPlannerFromEnv(
    { DEEPSEEK_API_KEY: 'test-key', DEEPSEEK_THINKING: 'enabled' },
    {
      fetch: async (_input, init) => {
        defaultThinkingBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse(completion({ kind: 'clarify', code: 'NO_METRIC', message: 'none' }))
      },
    },
  )
  await defaultThinkingPlanner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW })
  assert.equal(defaultThinkingBody?.max_tokens, 4096)
})

test('a response body failure is traced and retried, and retry exhaustion fails cleanly', async (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())
  const traces: DeepSeekPlannerTrace[] = []
  let calls = 0
  const planner = new DeepSeekPlanner({
    apiKey: 'test-key',
    baseUrl: 'https://deepseek.test',
    maxAttempts: 2,
    retryDelayMs: 0,
    onTrace: (trace) => traces.push(trace),
    fetch: async () => {
      calls++
      if (calls === 1) {
        const body = new ReadableStream({
          start(controller) {
            controller.error(new Error('stream broke'))
          },
        })
        return new Response(body, { status: 200 })
      }
      return jsonResponse(completion({ kind: 'clarify', code: 'NO_METRIC', message: 'none' }))
    },
  })
  const result = await planner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW })
  assert.equal(result.ok, false)
  assert.equal(calls, 2)
  assert.equal(traces.length, 2)
  assert.equal(traces[0]!.ok, false)
  assert.equal(traces[0]!.httpStatus, 200)
  assert.ok(traces[0]!.error)
  assert.equal(traces[1]!.ok, true)

  let failingCalls = 0
  const failingPlanner = new DeepSeekPlanner({
    apiKey: 'test-key',
    baseUrl: 'https://deepseek.test',
    maxAttempts: 2,
    maxTokens: 100,
    retryDelayMs: 0,
    fetch: async () => {
      failingCalls++
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('always broken'))
          },
        }),
        { status: 200 },
      )
    },
  })
  await assert.rejects(
    failingPlanner.plan({ question: 'x', ontology: fixture.body, now: TEST_NOW }),
    /DeepSeek response body failed/,
  )
  assert.equal(failingCalls, 2)
})

test('strict metric grounding rejects a metric inferred from world knowledge but semantic mode accepts it', async (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())
  const plan = { kind: 'plan', plan: { metric: 'revenue' } }
  const traces: DeepSeekPlannerTrace[] = []
  const makePlanner = (metricGrounding: 'strict' | 'semantic') =>
    new DeepSeekPlanner({
      apiKey: 'test-key',
      metricGrounding,
      onTrace: (trace) => traces.push(trace),
      fetch: async () => jsonResponse(completion(plan)),
    })
  const request = {
    question: '2024年各区域的销售额',
    ontology: fixture.body,
    now: TEST_NOW,
  }

  const strict = await makePlanner('strict').plan(request)
  assert.equal(strict.ok, false)
  if (!strict.ok) assert.equal(strict.issue.code, 'NO_METRIC')
  assert.equal(traces.at(-1)?.outcome, 'grounding-rejected')

  const semantic = await makePlanner('semantic').plan(request)
  assert.equal(semantic.ok, true)
  assert.equal(traces.at(-1)?.outcome, 'plan')

  const withPunctuation = structuredClone(fixture.body)
  withPunctuation.metrics.revenue!.synonyms.push('！！！')
  const punctuationStrict = await makePlanner('strict').plan({ ...request, ontology: withPunctuation })
  assert.equal(punctuationStrict.ok, false)
  assert.equal(traces.at(-1)?.outcome, 'grounding-rejected')
})
