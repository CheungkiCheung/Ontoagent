import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { commerceHints } from '../src/examples/commerce.ts'
import { bootCommerce, stopCommerce } from './helpers.ts'

test('the product boots as its own Cordis application with four services', async (t) => {
  const kernel = await bootCommerce()
  t.after(async () => stopCommerce(kernel))

  assert.equal(Context.is(kernel.ctx), true)
  assert.equal(typeof kernel.ctx.ontology.publish, 'function')
  assert.equal(typeof kernel.ctx.source.snapshot, 'function')
  assert.equal(typeof kernel.ctx.agent.ask, 'function')
  assert.equal(typeof kernel.ctx.evolution.evolve, 'function')
  assert.ok(kernel.ctx.registry.size >= 4)
  assert.equal(kernel.ctx.ontology.current?.version, 'v1')
  assert.equal(kernel.ctx.ontology.listVersions()[0], 'v1')
})

test('service listeners die with their Cordis fiber', async (t) => {
  const kernel = await bootCommerce({ publish: false })
  t.after(async () => stopCommerce(kernel))

  const seen: string[] = []
  const listenerFiber = kernel.ctx.plugin((ctx) => {
    ctx.on('ontology/published', (ontology, reason) => {
      seen.push(`${ontology.version}:${reason}`)
    })
  })
  await listenerFiber

  const snapshot = kernel.ctx.source.snapshot()
  const body = bootstrapOntology(snapshot, commerceHints).body
  kernel.ctx.ontology.publish(body, { reason: 'first' })
  assert.deepEqual(seen, ['v1:first'])

  await listenerFiber.dispose()
  const next = structuredClone(body)
  next.metrics.revenue!.synonyms.push('营业额')
  kernel.ctx.ontology.publish(next, { reason: 'second' })
  assert.equal(kernel.ctx.ontology.current?.version, 'v2')
  assert.deepEqual(seen, ['v1:first'])
})

test('root fiber disposal is repeatable and closes the source', async () => {
  const kernel = await bootCommerce({ publish: false })
  const source = kernel.ctx.source
  await kernel.ctx.fiber.dispose()
  assert.throws(() => source.snapshot(), /not open|closed|database/i)
  await kernel.ctx.fiber.dispose()
  const { rmSync } = await import('node:fs')
  rmSync(kernel.paths.dir, { recursive: true, force: true })
})
