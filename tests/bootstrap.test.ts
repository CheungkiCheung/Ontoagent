import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test from 'node:test'
import { SqliteSource } from '../src/adapters/sqlite-source.ts'
import { bootstrapOntology, BootstrapInputError } from '../src/engine/bootstrap.ts'
import { commerceHints, seedCommerceDatabase } from '../src/examples/commerce.ts'
import { createPaths } from './helpers.ts'

function snapshotCommerce() {
  const paths = createPaths()
  seedCommerceDatabase(paths.databasePath)
  const source = new SqliteSource(paths.databasePath)
  const snapshot = source.snapshot()
  source.close()
  return { snapshot, cleanup: () => rmSync(paths.dir, { recursive: true, force: true }) }
}

test('bootstrap derives entities, foreign-key relations, profiles and evidence without hints', () => {
  const { snapshot, cleanup } = snapshotCommerce()
  try {
    assert.deepEqual(
      snapshot.tables.map((table) => table.name),
      ['customers', 'order_items', 'orders', 'products'],
    )
    const { body } = bootstrapOntology(snapshot)

    assert.deepEqual(Object.keys(body.entities).sort(), [
      'customers',
      'order_items',
      'orders',
      'products',
    ])
    assert.equal(body.entities.orders!.table, 'orders')
    assert.equal(body.entities.orders!.primaryKey, 'id')
    assert.equal(body.entities.orders!.properties.customerId!.column, 'customer_id')
    assert.equal(body.entities.orders!.properties.customerId!.role, 'identifier')
    assert.equal(body.entities.orders!.properties.orderedAt!.role, 'time')
    assert.equal(body.entities.orders!.properties.totalCents!.role, 'measure')
    assert.equal(body.entities.customers!.properties.region!.role, 'dimension')
    assert.equal(body.entities.orders!.properties.totalCents!.evidence[0]!.kind, 'schema')

    assert.deepEqual(Object.keys(body.relations).sort(), [
      'order_items_orders',
      'order_items_products',
      'orders_customers',
    ])
    const relation = body.relations.order_items_orders!
    assert.equal(relation.from, 'order_items')
    assert.equal(relation.to, 'orders')
    assert.equal(relation.fromColumn, 'orderId')
    assert.equal(relation.toColumn, 'id')
    assert.equal(relation.cardinality, 'many-to-one')
    assert.equal(relation.evidence[0]!.kind, 'schema')

    assert.ok(body.metrics.orders_count)
    assert.equal(body.metrics.orders_count!.agg, 'count')
    assert.ok(body.metrics.orders_totalCents_sum)
    assert.equal(body.metrics.orders_totalCents_sum!.agg, 'sum')
    assert.equal(body.metrics.orders_totalCents_sum!.scale, 0.01)
    assert.equal(body.metrics.orders_totalCents_sum!.property, 'totalCents')

    const region = body.entities.customers!.properties.region!
    assert.ok(region.examples?.includes('华东'))
    assert.equal(body.entities.orders!.properties.customerId!.role, 'identifier')
  } finally {
    cleanup()
  }
})

test('hints supply reviewed business vocabulary and replace auto metrics', () => {
  const { snapshot, cleanup } = snapshotCommerce()
  try {
    const { body, notes } = bootstrapOntology(snapshot, commerceHints)
    assert.deepEqual(Object.keys(body.metrics).sort(), [
      'customers_who_ordered',
      'order_count',
      'revenue',
      'units_sold',
    ])
    assert.equal(body.entities.customers!.label, '客户')
    assert.equal(body.entities.customers!.properties.region!.label, '区域')
    assert.ok(body.entities.customers!.properties.region!.synonyms.includes('地区'))
    assert.equal(body.entities.orders!.properties.orderedAt!.role, 'time')
    assert.equal(body.entities.orders!.properties.totalCents!.role, 'measure')

    const revenue = body.metrics.revenue!
    assert.equal(revenue.agg, 'sum')
    assert.equal(revenue.property, 'totalCents')
    assert.equal(revenue.scale, 0.01)
    assert.equal(revenue.unit, 'CNY')
    assert.deepEqual(revenue.where, [
      { field: 'orders.status', op: 'eq', value: 'completed' },
    ])
    assert.equal(revenue.evidence[0]!.kind, 'glossary')
    assert.equal(body.entities.customers!.evidence.at(-1)!.kind, 'glossary')
    assert.ok(Array.isArray(notes))
  } finally {
    cleanup()
  }
})

test('invalid hints fail at the boundary instead of publishing a bad ontology', () => {
  const { snapshot, cleanup } = snapshotCommerce()
  try {
    assert.throws(
      () =>
        bootstrapOntology(snapshot, {
          metrics: [
            {
              name: 'broken',
              label: 'Broken',
              entity: 'missing_table',
              agg: 'sum',
              property: 'x',
            },
          ],
        }),
      BootstrapInputError,
    )
    assert.throws(
      () =>
        bootstrapOntology(snapshot, {
          metrics: [
            {
              name: 'broken',
              label: 'Broken',
              entity: 'orders',
              agg: 'sum',
              property: 'no_such_column',
            },
          ],
        }),
      BootstrapInputError,
    )
  } finally {
    cleanup()
  }
})
