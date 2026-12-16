import assert from 'node:assert/strict'
import test from 'node:test'
import { toOntologyBody } from '../src/domain/ontology.ts'
import { runEval } from '../src/engine/evaluate.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { FileWorkspace } from '../src/engine/workspace.ts'
import { commerceCases } from '../src/examples/commerce.ts'
import { EvolutionError } from '../src/kernel/services.ts'
import { bootCommerce, stopCommerce, TEST_NOW } from './helpers.ts'

const synonymMutation = {
  type: 'add-metric-synonym',
  metric: 'revenue',
  synonym: '销售额',
} as const

test('a failed question becomes a typed candidate, passes the gate, and ships as v2', async (t) => {
  let kernel = await bootCommerce()
  let closed = false
  t.after(async () => {
    if (!closed) await stopCommerce(kernel)
  })

  const baseline = await runEval({
    body: toOntologyBody(kernel.ctx.ontology.requireCurrent()),
    cases: commerceCases,
    source: kernel.ctx.source,
    planner: new LexicalPlanner(),
    now: TEST_NOW,
  })
  assert.deepEqual({ total: baseline.total, passed: baseline.passed }, { total: 11, passed: 10 })
  assert.equal(baseline.results.find((result) => result.id === 'sales-overview')?.passed, false)
  const before = await kernel.ctx.agent.ask('2024年各区域的销售额')
  assert.equal(before.status, 'needs-clarification')

  const candidate = await kernel.ctx.evolution.evolve(synonymMutation, {
    reason: 'sales overview question cannot ground the word 销售额',
    evidence: ['eval:sales-overview', 'question:2024年各区域的销售额'],
  })
  assert.equal(candidate.state, 'promoted')
  assert.equal(candidate.promotedVersion, 'v2')
  assert.deepEqual(candidate.before, { total: 11, passed: 10 })
  assert.deepEqual(candidate.after, { total: 11, passed: 11 })
  assert.deepEqual(candidate.improvements, ['sales-overview'])
  assert.deepEqual(candidate.regressions, [])

  const current = kernel.ctx.ontology.requireCurrent()
  assert.equal(current.version, 'v2')
  assert.equal(current.parent, 'v1')
  assert.ok(current.metrics.revenue!.synonyms.includes('销售额'))
  assert.equal(current.reason, `evolution:${candidate.id}`)

  const after = await kernel.ctx.agent.ask('2024年各区域的销售额')
  if (after.status !== 'answered') assert.fail(JSON.stringify(after))
  assert.equal(after.ontologyVersion, 'v2')
  assert.deepEqual(after.rows, [
    { 'customers.region': '华东', revenue: 1381 },
    { 'customers.region': '华北', revenue: 226 },
    { 'customers.region': '华南', revenue: 387 },
  ])

  const ledger = new FileWorkspace(kernel.paths.workspaceDir).readLedger()
  assert.deepEqual(
    ledger.filter((entry) => entry.candidateId === candidate.id).map((entry) => entry.type),
    ['candidate/proposed', 'candidate/evaluated', 'candidate/promoted'],
  )
  assert.deepEqual(
    ledger.filter((entry) => entry.type === 'ontology/published').map((entry) => entry.version),
    ['v1', 'v2'],
  )
  assert.equal(new FileWorkspace(kernel.paths.workspaceDir).loadCandidate(candidate.id)?.state, 'promoted')

  const replay = await kernel.ctx.evolution.evolve(synonymMutation, {
    reason: 'retry the same proposal',
    evidence: [],
  })
  assert.equal(replay.id, candidate.id)
  assert.equal(replay.state, 'promoted')
  assert.equal(kernel.ctx.ontology.requireCurrent().version, 'v2')
  assert.equal(
    new FileWorkspace(kernel.paths.workspaceDir)
      .readLedger()
      .filter((entry) => entry.type === 'ontology/published').length,
    2,
  )

  kernel.ctx.evolution.rollback('v1', 'quality incident drill')
  assert.equal(kernel.ctx.ontology.requireCurrent().version, 'v1')
  const rolledBack = await kernel.ctx.agent.ask('2024年各区域的销售额')
  assert.equal(rolledBack.status, 'needs-clarification')
  kernel.ctx.evolution.rollback('v2', 'resume after drill')
  assert.equal(kernel.ctx.ontology.requireCurrent().version, 'v2')
  const restored = await kernel.ctx.agent.ask('2024年各区域的销售额')
  assert.equal(restored.status, 'answered')

  // A fresh Cordis application in the same workspace resumes the published state.
  await kernel.ctx.fiber.dispose()
  closed = true
  kernel = await bootCommerce({ paths: kernel.paths, seed: false, publish: false })
  try {
    assert.equal(kernel.ctx.ontology.current?.version, 'v2')
    assert.equal(kernel.ctx.evolution.list().find((item) => item.id === candidate.id)?.state, 'promoted')
    const resumed = await kernel.ctx.agent.ask('2024年各区域的销售额')
    assert.equal(resumed.status, 'answered')
    assert.ok(
      new FileWorkspace(kernel.paths.workspaceDir)
        .readLedger()
        .some((entry) => entry.type === 'candidate/promoted' && entry.candidateId === candidate.id),
    )
  } finally {
    await stopCommerce(kernel)
  }
})

test('a candidate that regresses a passing question is rejected and never published', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  const rejected = await kernel.ctx.evolution.evolve(
    { type: 'add-metric-synonym', metric: 'revenue', synonym: '订单量' },
    { reason: 'test a colliding synonym', evidence: ['hypothesis: 订单量 is unambiguous'] },
  )
  assert.equal(rejected.state, 'rejected')
  assert.deepEqual(rejected.improvements, [])
  assert.ok(rejected.regressions.includes('order-volume-by-category'))
  assert.deepEqual(rejected.before, { total: 11, passed: 10 })
  assert.deepEqual(rejected.after, { total: 11, passed: 9 })
  assert.equal(kernel.ctx.ontology.requireCurrent().version, 'v1')
  assert.throws(
    () => kernel.ctx.evolution.promote(rejected.id),
    (error: unknown) => error instanceof EvolutionError && error.code === 'GATE_NOT_PASSED',
  )

  const stillWorks = await kernel.ctx.agent.ask('2024年各品类的订单量')
  assert.equal(stillWorks.status, 'answered')
  const ledger = new FileWorkspace(kernel.paths.workspaceDir).readLedger()
  const evaluation = ledger.find(
    (entry) => entry.type === 'candidate/evaluated' && entry.candidateId === rejected.id,
  )
  assert.equal(evaluation?.verdict, 'rejected')
  assert.ok(Array.isArray(evaluation?.regressions))
})

test('a passing candidate becomes stale when another ontology version lands first', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  const proposed = kernel.ctx.evolution.propose(synonymMutation, { reason: 'prepare a candidate' })
  const evaluated = await kernel.ctx.evolution.evaluate(proposed.id)
  assert.equal(evaluated.state, 'passed')

  const hotfix = structuredClone(toOntologyBody(kernel.ctx.ontology.requireCurrent()))
  hotfix.metrics.revenue!.synonyms.push('营业额')
  const published = kernel.ctx.ontology.publish(hotfix, { reason: 'manual hotfix' })
  assert.equal(published.version, 'v2')
  assert.throws(
    () => kernel.ctx.evolution.promote(proposed.id),
    (error: unknown) => error instanceof EvolutionError && error.code === 'STALE_CANDIDATE',
  )
  assert.equal(kernel.ctx.ontology.requireCurrent().version, 'v2')
})
