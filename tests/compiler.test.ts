import assert from 'node:assert/strict'
import test from 'node:test'
import type { QueryPlan } from '../src/domain/query.ts'
import { compileQuery, SemanticError } from '../src/engine/semantic-compiler.ts'
import { loadCommerceFixture } from './helpers.ts'

const year = [
  { field: 'orders.orderedAt' as const, op: 'gte' as const, value: '2024-01-01' },
  { field: 'orders.orderedAt' as const, op: 'lt' as const, value: '2025-01-01' },
]

function compileError(body: Parameters<typeof compileQuery>[0], plan: QueryPlan): SemanticError {
  try {
    compileQuery(body, plan)
  } catch (error) {
    assert.ok(error instanceof SemanticError)
    return error
  }
  assert.fail('Expected compileQuery to reject the plan')
}

test('compiles a typed plan into parameterised SQL and a stable column shape', (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())

  const compiled = compileQuery(fixture.body, {
    metric: 'revenue',
    dimensions: ['customers.region'],
    filters: year,
  })
  assert.deepEqual(
    compiled.columns.map((column) => [column.ref, column.kind]),
    [
      ['customers.region', 'dimension'],
      ['revenue', 'metric'],
    ],
  )
  assert.match(compiled.sql, /SUM\("orders"\."total_cents"\)/)
  assert.match(compiled.sql, /\* 0\.01/)
  assert.match(
    compiled.sql,
    /LEFT JOIN "customers" AS "customers" ON "orders"\."customer_id" = "customers"\."id"/,
  )
  assert.match(compiled.sql, /GROUP BY/)
  assert.match(compiled.sql, /ORDER BY "customers\.region" ASC/)
  assert.deepEqual(compiled.params, ['completed', '2024-01-01', '2025-01-01'])
  assert.equal(compiled.sql.includes('2024'), false)

  const rows = fixture.source.run(compiled.sql, compiled.params)
  assert.deepEqual(
    rows.map((row) => [row['customers.region'], row.revenue]),
    [
      ['华东', 1381],
      ['华北', 226],
      ['华南', 387],
    ],
  )
})

test('rejects a dimension that would multiply the metric base rows', (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())

  const error = compileError(fixture.body, {
    metric: 'revenue',
    dimensions: ['products.category'],
  })
  assert.equal(error.code, 'UNREACHABLE_FIELD')
  assert.match(error.message, /multiply/)
})

test('metric where-clauses are baked into SQL and conflicting user filters are rejected', (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())

  const compiled = compileQuery(fixture.body, { metric: 'revenue' })
  assert.match(compiled.sql, /"orders"\."status" = \?/)
  assert.deepEqual(compiled.params, ['completed'])

  const error = compileError(fixture.body, {
    metric: 'revenue',
    filters: [{ field: 'orders.status', op: 'eq', value: 'cancelled' }],
  })
  assert.equal(error.code, 'CONFLICTING_FILTER')
})

test('limits need an explicit order and validate their range', (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())

  const missingOrder = compileError(fixture.body, { metric: 'units_sold', limit: 3 })
  assert.equal(missingOrder.code, 'MISSING_ORDER_BY')

  const zero = compileError(fixture.body, {
    metric: 'units_sold',
    dimensions: ['products.name'],
    orderBy: { by: 'metric', direction: 'desc' },
    limit: 0,
  })
  assert.equal(zero.code, 'INVALID_LIMIT')

  const tooLarge = compileError(fixture.body, {
    metric: 'units_sold',
    dimensions: ['products.name'],
    orderBy: { by: 'metric', direction: 'desc' },
    limit: 1001,
  })
  assert.equal(tooLarge.code, 'INVALID_LIMIT')

  const wrongOrderField = compileError(fixture.body, {
    metric: 'units_sold',
    dimensions: ['products.category'],
    orderBy: { by: 'products.name', direction: 'desc' },
  })
  assert.equal(wrongOrderField.code, 'INVALID_ORDER_BY')
})

test('filter values are bound as parameters, not interpolated into SQL', (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())

  const attack = "x' OR 1=1 --"
  const compiled = compileQuery(fixture.body, {
    metric: 'revenue',
    filters: [{ field: 'customers.region', op: 'eq', value: attack }],
  })
  assert.equal(compiled.sql.includes(attack), false)
  assert.ok(compiled.params.includes(attack))
  assert.match(compiled.sql, /"customers"\."region" = \?/)

  const rows = fixture.source.run(compiled.sql, compiled.params)
  assert.deepEqual(rows, [{ revenue: null }])
})

test('aggregation semantics stay inside the ontology definition', (t) => {
  const fixture = loadCommerceFixture()
  t.after(() => fixture.dispose())

  const count = compileQuery(fixture.body, {
    metric: 'order_count',
    dimensions: ['products.category'],
  })
  assert.match(count.sql, /COUNT\(DISTINCT "order_items"\."order_id"\) AS "order_count"/)

  const unknownMetric = compileError(fixture.body, { metric: 'profit' })
  assert.equal(unknownMetric.code, 'UNKNOWN_METRIC')

  const unknownField = compileError(fixture.body, {
    metric: 'revenue',
    filters: [{ field: 'customers.salary', op: 'eq', value: 1 }],
  })
  assert.equal(unknownField.code, 'UNKNOWN_FIELD')
})
