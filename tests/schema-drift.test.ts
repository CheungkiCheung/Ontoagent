import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { startPlatformServer, type RunningPlatformServer } from '../src/platform/server.ts'
import { WorkspaceManager } from '../src/platform/workspaces.ts'

async function getJson(api: RunningPlatformServer, path: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${api.url}${path}`)
  return { status: response.status, body: await response.json() }
}

async function postJson(
  api: RunningPlatformServer,
  path: string,
  body: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

test('source drift invalidates certification, blocks trust operations, and permits recertify or redraft', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ontoagent-drift-'))
  const manager = new WorkspaceManager({
    dataDir: join(root, 'platform'),
    planner: new LexicalPlanner(),
    plannerInfo: { label: 'Lexical planner' },
  })
  await manager.initialize()
  const api = await startPlatformServer(manager, { port: 0, quiet: true })
  t.after(async () => {
    await api.close()
    await manager.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const source = manager.current().ctx.source.databasePath
  const initial = await getJson(api, '/api/state')
  assert.equal(initial.body.schemaHealth.status, 'certified')
  assert.equal(initial.body.schemaHealth.compatibilityIssues.length, 0)

  const alter = new DatabaseSync(source)
  alter.exec('ALTER TABLE customers ADD COLUMN loyalty_tier TEXT')
  alter.close()
  const drifted = await getJson(api, '/api/state')
  assert.equal(drifted.body.schemaHealth.status, 'drifted')
  assert.ok(drifted.body.schemaHealth.changedTables.includes('customers'))
  assert.equal(drifted.body.schemaHealth.recertifiable, true)
  assert.equal(drifted.body.schemaHealth.compatibilityIssues.length, 0)

  const blockedAsk = await postJson(api, '/api/ask', { question: '2024年各区域的订单金额' })
  assert.equal(blockedAsk.status, 409)
  assert.equal(blockedAsk.body.error.code, 'SCHEMA_DRIFTED')
  const blockedProposal = await postJson(api, '/api/evolution/propose', {
    mutation: { type: 'add-metric-synonym', metric: 'revenue', synonym: '销售收入' },
  })
  assert.equal(blockedProposal.status, 409)
  assert.equal(blockedProposal.body.error.code, 'SCHEMA_DRIFTED')
  const blockedDevRun = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(blockedDevRun.status, 409)
  assert.equal(blockedDevRun.body.error.code, 'SCHEMA_DRIFTED')

  const recertified = await postJson(api, '/api/schema/recertify', {
    note: 'Reviewed an additive optional column.',
  })
  assert.equal(recertified.status, 200)
  assert.equal(recertified.body.schemaHealth.status, 'certified')
  const afterRecertify = await postJson(api, '/api/ask', {
    question: '2024年各区域的订单金额',
  })
  assert.equal(afterRecertify.status, 200)
  assert.equal(afterRecertify.body.status, 'answered')

  const dataEdit = new DatabaseSync(source)
  dataEdit.exec("UPDATE customers SET region = '测试区域' WHERE id = 1")
  dataEdit.close()
  const afterDataEdit = await getJson(api, '/api/state')
  assert.equal(afterDataEdit.body.schemaHealth.status, 'certified')

  const breaking = new DatabaseSync(source)
  breaking.exec('ALTER TABLE customers DROP COLUMN region')
  breaking.close()
  const broken = await getJson(api, '/api/state')
  assert.equal(broken.body.schemaHealth.status, 'drifted')
  assert.equal(broken.body.schemaHealth.recertifiable, false)
  assert.ok(
    broken.body.schemaHealth.compatibilityIssues.some((issue: string) => issue.includes('region')),
  )
  const rejectedRecertify = await postJson(api, '/api/schema/recertify', { note: 'trying anyway' })
  assert.equal(rejectedRecertify.status, 409)
  assert.equal(rejectedRecertify.body.error.code, 'SCHEMA_INCOMPATIBLE')

  const redraft = await postJson(api, '/api/schema/redraft', {})
  assert.equal(redraft.status, 200)
  assert.ok(redraft.body.draft)
  assert.equal('region' in redraft.body.draft.body.entities.customers.properties, false)
  const published = await postJson(api, '/api/onboarding/publish', {})
  assert.equal(published.status, 200)
  const healed = await getJson(api, '/api/state')
  assert.equal(healed.body.schemaHealth.status, 'certified')
  assert.equal(healed.body.onboarding, null)
  assert.equal(healed.body.ontology.version, 'v2')
})
