import assert from 'node:assert/strict'
import test from 'node:test'
import { compareRows } from '../src/engine/evaluate.ts'
import { commerceCases } from '../src/examples/commerce.ts'
import { bootCommerce, stopCommerce, TEST_NOW } from './helpers.ts'

test('answers every reviewed baseline question through the Cordis services', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  assert.equal(kernel.ctx.ontology.current?.version, 'v1')
  for (const testCase of commerceCases) {
    if (testCase.id === 'sales-overview') continue
    const result = await kernel.ctx.agent.ask(testCase.question)
    if (result.status !== 'answered') {
      assert.fail(`${testCase.id} expected an answer, got ${JSON.stringify(result)}`)
    }
    assert.equal(result.ontologyVersion, 'v1')
    assert.equal(result.question, testCase.question)
    assert.ok(result.columns.length >= 1)
    assert.match(result.sql, /^SELECT /)
    assert.ok(Array.isArray(result.params))
    assert.ok(Number.isFinite(result.latencyMs))
    assert.equal(
      compareRows(result.rows, testCase.expected ?? [], result.plan.orderBy !== undefined),
      true,
      `${testCase.id}: ${JSON.stringify(result.rows)}`,
    )
  }
})

test('a question the ontology cannot ground returns a clarification, not fabricated SQL', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  const result = await kernel.ctx.agent.ask('2024年各区域的销售额')
  assert.equal(result.status, 'needs-clarification')
  if (result.status === 'needs-clarification') {
    assert.equal(result.code, 'NO_METRIC')
    assert.match(result.hint ?? '', /订单金额/)
  }

  const noOntology = await bootCommerce({ publish: false })
  try {
    assert.equal(noOntology.ctx.ontology.current, undefined)
    const missing = await noOntology.ctx.agent.ask('2024年各区域的订单金额')
    assert.equal(missing.status, 'error')
    if (missing.status === 'error') assert.equal(missing.code, 'NO_ONTOLOGY')
  } finally {
    await stopCommerce(noOntology)
  }
})

test('observed values and dates are bound parameters, never SQL text', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  const result = await kernel.ctx.agent.ask('2024年华东的订单金额')
  if (result.status !== 'answered') assert.fail(JSON.stringify(result))
  assert.equal(result.sql.includes('华东'), false)
  assert.equal(result.sql.includes('2024-01-01'), false)
  assert.ok(result.params.includes('华东'))
  assert.ok(result.params.includes('2024-01-01'))
  assert.ok(result.params.includes('2025-01-01'))
  assert.equal(compareRows(result.rows, [{ revenue: 1381 }], false), true)
  assert.equal(result.plan.filters?.length, 3)
})

test('top-N plans carry an explicit order and limit', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  const result = await kernel.ctx.agent.ask('2024年销量最高的3个商品')
  if (result.status !== 'answered') assert.fail(JSON.stringify(result))
  assert.deepEqual(result.plan.orderBy, { by: 'metric', direction: 'desc' })
  assert.equal(result.plan.limit, 3)
  assert.deepEqual(result.plan.dimensions, ['products.name'])
  assert.deepEqual(
    result.rows.map((row) => row['products.name']),
    ['无线鼠标', '笔记本', '机械键盘'],
  )
})

test('the source connection is read-only', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  assert.throws(() => kernel.ctx.source.run('DELETE FROM orders', []), /readonly/i)
  assert.equal(kernel.ctx.source.snapshot().tables.find((table) => table.name === 'orders')?.rowCount, 11)
})
