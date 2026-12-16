import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SqliteSource } from '../src/adapters/sqlite-source.ts'
import { toOntologyBody } from '../src/domain/ontology.ts'
import type { Planner } from '../src/domain/query.ts'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { compileQuery, SemanticError } from '../src/engine/semantic-compiler.ts'
import { bootCommerce, createPaths, stopCommerce } from './helpers.ts'

test('composite primary keys never expose reverse joins', () => {
  const paths = createPaths()
  const db = new DatabaseSync(paths.databasePath)
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE customer_tags (
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      tag_id INTEGER NOT NULL REFERENCES tags(id),
      PRIMARY KEY (customer_id, tag_id)
    );
    INSERT INTO customers VALUES (1, 'a'), (2, 'b');
    INSERT INTO tags VALUES (1, 'vip'), (2, 'new');
    INSERT INTO customer_tags VALUES (1, 1), (1, 2), (2, 1);
  `)
  db.close()

  const source = new SqliteSource(paths.databasePath)
  try {
    const snapshot = source.snapshot()
    const linkTable = snapshot.tables.find((table) => table.name === 'customer_tags')!
    assert.deepEqual(linkTable.primaryKeyColumns, ['customer_id', 'tag_id'])
    assert.equal(linkTable.columns.some((column) => column.primaryKey), false)

    const { body } = bootstrapOntology(snapshot)
    assert.equal(body.entities.customer_tags!.primaryKey, undefined)
    for (const relation of Object.values(body.relations)) {
      assert.equal(relation.cardinality, 'many-to-one', relation.name)
    }

    assert.throws(
      () => compileQuery(body, { metric: 'customers_count', dimensions: ['tags.name'] }),
      (error: unknown) => error instanceof SemanticError && error.code === 'UNREACHABLE_FIELD',
    )

    const safe = compileQuery(body, { metric: 'customer_tags_count', dimensions: ['tags.name'] })
    const rows = source.run(safe.sql, safe.params)
    assert.deepEqual(
      Object.fromEntries(rows.map((row) => [row['tags.name'], row.customer_tags_count])),
      { vip: 2, new: 1 },
    )
  } finally {
    source.close()
    rmSync(paths.dir, { recursive: true, force: true })
  }
})

test('overlapping sampled values choose the specific value or ask for a clarification', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  const body = structuredClone(toOntologyBody(kernel.ctx.ontology.requireCurrent()))
  const name = body.entities.products!.properties.name!
  name.examples = [...(name.examples ?? []), '笔记本支架']
  kernel.ctx.ontology.publish(body, { reason: 'test: overlapping sampled product names' })

  const specific = await kernel.ctx.agent.ask('2024年笔记本支架的销量')
  if (specific.status !== 'answered') assert.fail(JSON.stringify(specific))
  assert.deepEqual(
    specific.plan.filters?.filter((filter) => filter.field === 'products.name'),
    [{ field: 'products.name', op: 'eq', value: '笔记本支架' }],
  )

  const mixed = await kernel.ctx.agent.ask('2024年笔记本和笔记本支架的销量')
  assert.equal(mixed.status, 'needs-clarification')
  if (mixed.status === 'needs-clarification') assert.equal(mixed.code, 'AMBIGUOUS_FILTER')
})

test('a planner gets a copy of the ontology and its throw becomes a structured error', async (t) => {
  const lexical = new LexicalPlanner()
  const mutatingPlanner: Planner = {
    plan(request) {
      request.ontology.metrics.revenue!.synonyms.push('planner-injected')
      return lexical.plan(request)
    },
  }
  const kernel = await bootCommerce({ planner: mutatingPlanner })
  t.after(async () => stopCommerce(kernel))

  const result = await kernel.ctx.agent.ask('2024年各区域的订单金额')
  assert.equal(result.status, 'answered')
  const revenue = kernel.ctx.ontology.requireCurrent().metrics.revenue!
  assert.equal(revenue.synonyms.includes('planner-injected'), false)
  assert.equal(Object.isFrozen(revenue), true)

  const throwingKernel = await bootCommerce({
    planner: {
      plan() {
        throw new Error('planner exploded')
      },
    },
  })
  try {
    const failed = await throwingKernel.ctx.agent.ask('任意问题')
    assert.equal(failed.status, 'error')
    if (failed.status === 'error') {
      assert.equal(failed.code, 'PLANNER_FAILED')
      assert.match(failed.message, /planner exploded/)
    }
  } finally {
    await stopCommerce(throwingKernel)
  }
})

test('evaluation isolates a mutating planner so a regressing candidate is still rejected', async (t) => {
  const lexical = new LexicalPlanner()
  const mutatingPlanner: Planner = {
    plan(request) {
      request.ontology.metrics.revenue!.synonyms.push('planner-injected')
      return lexical.plan(request)
    },
  }
  const kernel = await bootCommerce({ planner: mutatingPlanner })
  t.after(async () => stopCommerce(kernel))

  const candidate = await kernel.ctx.evolution.evolve(
    { type: 'add-metric-synonym', metric: 'revenue', synonym: '订单量' },
    { reason: 'test regression gate with a hostile planner', evidence: ['hypothesis'] },
  )
  assert.equal(candidate.state, 'rejected')
  assert.deepEqual(candidate.before, { total: 11, passed: 10 })
  assert.ok(candidate.regressions.includes('order-volume-by-category'))
  assert.equal(kernel.ctx.ontology.requireCurrent().version, 'v1')
})
