import assert from 'node:assert/strict'
import test from 'node:test'
import type { LoadedHoldout } from '../src/domain/holdout.ts'
import type { Planner } from '../src/domain/query.ts'
import { parseHoldoutSet } from '../src/engine/holdout.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { commerceCases } from '../src/examples/commerce.ts'
import { startPlatformServer, type RunningPlatformServer } from '../src/platform/server.ts'
import { createSchemaCertification } from '../src/platform/schema-certification.ts'
import type { PlatformHost, PlatformRuntime, WorkspaceListing } from '../src/platform/types.ts'
import { bootCommerce, stopCommerce, type CommerceKernel } from './helpers.ts'

function hostFromKernel(
  kernel: CommerceKernel,
  planner: Planner,
  holdout?: LoadedHoldout,
): { host: PlatformHost; runtime: PlatformRuntime } {
  const runtime: PlatformRuntime = {
    id: 'test-workspace',
    name: 'Test commerce',
    sourceLabel: 'commerce.sqlite',
    ctx: kernel.ctx,
    cases: commerceCases,
    planner,
    plannerInfo: { label: 'Lexical planner' },
    suggestions: [],
    ...(holdout ? { holdout } : {}),
    recentAsks: [],
    lastDevRun: null,
    lastHoldoutRun: null,
    evalHistory: [],
    schemaCertification: createSchemaCertification(
      kernel.ctx.source.snapshot(),
      kernel.ctx.ontology.current?.version ?? null,
      'initial',
    ),
    failures: [],
    draft: null,
  }
  const listing = async (): Promise<WorkspaceListing[]> => [
    {
      id: runtime.id,
      name: runtime.name,
      sourceLabel: runtime.sourceLabel,
      createdAt: '2026-12-16T12:00:00.000Z',
      isActive: true,
      ontologyVersion: runtime.ctx.ontology.current?.version ?? null,
      counts: null,
      hasDraft: runtime.draft !== null,
    },
  ]
  return {
    runtime,
    host: {
      current: () => runtime,
      list: listing,
      createFromSqlite: async () => {
        throw new Error('onboarding is not configured in this test host')
      },
      activate: async (id) => {
        if (id !== runtime.id) throw new Error('unknown workspace')
        return runtime
      },
      publishDraft: async () => runtime,
      updateDraft: async () => {
        throw new Error('draft editing is not configured in this test host')
      },
      addDevCase: async () => {
        throw new Error('dev cases are not configured in this test host')
      },
      removeDevCase: async () => {
        throw new Error('dev cases are not configured in this test host')
      },
      bindHoldout: async () => {
        throw new Error('holdout binding is not configured in this test host')
      },
      recordFailure: async () => {
        throw new Error('failure inbox is not configured in this test host')
      },
      dismissFailure: async () => {
        throw new Error('failure inbox is not configured in this test host')
      },
      proposeFailure: async () => {
        throw new Error('failure inbox is not configured in this test host')
      },
      previewFailureSolution: async () => {
        throw new Error('failure inbox is not configured in this test host')
      },
      recertifySchema: async () => {
        throw new Error('schema recertification is not configured in this test host')
      },
      redraftFromSource: async () => {
        throw new Error('source redraft is not configured in this test host')
      },
      deleteWorkspace: async () => {
        throw new Error('workspace deletion is not configured in this test host')
      },
    },
  }
}

async function startApi(
  planner: Planner,
  holdout?: LoadedHoldout,
): Promise<{ kernel: CommerceKernel; api: RunningPlatformServer; runtime: PlatformRuntime }> {
  const kernel = await bootCommerce({ planner })
  const { host, runtime } = hostFromKernel(kernel, planner, holdout)
  const api = await startPlatformServer(host, {
    port: 0,
    quiet: true,
  })
  return { kernel, api, runtime }
}

async function getJson(
  api: RunningPlatformServer,
  path: string,
): Promise<{ status: number; body: any }> {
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

async function closeApi(kernel: CommerceKernel, api: RunningPlatformServer): Promise<void> {
  await api.close()
  await stopCommerce(kernel)
}

test('the platform API serves state, ontology and traceable answers over HTTP', async (t) => {
  const { kernel, api } = await startApi(new LexicalPlanner())
  t.after(async () => closeApi(kernel, api))

  const health = await getJson(api, '/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)

  const state = await getJson(api, '/api/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.ontology.version, 'v1')
  assert.deepEqual(state.body.ontology.counts, {
    entities: 4,
    relations: 3,
    metrics: 4,
    properties: 18,
  })
  assert.equal(state.body.dev.cases.length, 11)
  assert.equal(state.body.holdout.configured, false)
  assert.deepEqual(state.body.planner, { label: 'Lexical planner' })

  const ontology = await getJson(api, '/api/ontology')
  assert.equal(ontology.body.ontology.metrics.revenue.name, 'revenue')
  assert.equal(ontology.body.activeVersion, 'v1')
  assert.equal(ontology.body.versions.length, 1)

  const asked = await postJson(api, '/api/ask', { question: '2024年各区域的订单金额' })
  assert.equal(asked.status, 200)
  assert.equal(asked.body.status, 'answered')
  assert.equal(asked.body.ontologyVersion, 'v1')
  assert.match(asked.body.sql, /^SELECT /)
  assert.equal(asked.body.rows.length, 3)

  const afterAsk = await getJson(api, '/api/state')
  assert.equal(afterAsk.body.recentAsks.length, 1)
  assert.equal(afterAsk.body.recentAsks[0].question, '2024年各区域的订单金额')

  const badQuestion = await postJson(api, '/api/ask', { question: '   ' })
  assert.equal(badQuestion.status, 400)
  assert.equal(badQuestion.body.error.code, 'INVALID_FIELD')

  const plainText = await fetch(`${api.url}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ question: '2024年各区域的订单金额' }),
  })
  assert.equal(plainText.status, 415)
  const crossOrigin = await fetch(`${api.url}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://attacker.example' },
    body: JSON.stringify({ question: '2024年各区域的订单金额' }),
  })
  assert.equal(crossOrigin.status, 403)
  const localOrigin = await fetch(`${api.url}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:4320' },
    body: JSON.stringify({ question: ' ' }),
  })
  assert.equal(localOrigin.status, 400)

  const missingRoute = await getJson(api, '/api/nope')
  assert.equal(missingRoute.status, 404)
})

test('evolution endpoints gate changes, publish a new version, and keep history readable', async (t) => {
  const { kernel, api } = await startApi(new LexicalPlanner())
  t.after(async () => closeApi(kernel, api))

  const proposed = await postJson(api, '/api/evolution/propose', {
    mutation: { type: 'add-metric-synonym', metric: 'revenue', synonym: '销售额' },
    reason: 'Business users say 销售额 for the order amount.',
    evidence: ['workbench-test'],
  })
  assert.equal(proposed.status, 200)
  assert.equal(proposed.body.candidate.state, 'proposed')
  const candidateId = proposed.body.candidate.id as string

  const evaluated = await postJson(api, '/api/evolution/evaluate', { candidateId })
  assert.equal(evaluated.status, 200)
  assert.equal(evaluated.body.candidate.state, 'passed')
  assert.equal(evaluated.body.candidate.before.passed, 10)
  assert.equal(evaluated.body.candidate.after.passed, 11)

  const promoted = await postJson(api, '/api/evolution/promote', { candidateId })
  assert.equal(promoted.status, 200)
  assert.equal(promoted.body.candidate.state, 'promoted')
  assert.equal(promoted.body.ontology.version, 'v2')

  const state = await getJson(api, '/api/state')
  assert.equal(state.body.ontology.version, 'v2')
  assert.equal(state.body.versions.length, 2)
  assert.equal(state.body.candidates[0].promotedVersion, 'v2')

  const active = await getJson(api, '/api/ontology')
  assert.ok(active.body.ontology.metrics.revenue.synonyms.includes('销售额'))
  const history = await getJson(api, '/api/ontology?version=v1')
  assert.equal(history.body.ontology.version, 'v1')
  assert.equal(history.body.activeVersion, 'v2')
  assert.equal(history.body.ontology.metrics.revenue.synonyms.includes('销售额'), false)

  const rolledBack = await postJson(api, '/api/evolution/rollback', {
    version: 'v1',
    reason: 'test rollback',
  })
  assert.equal(rolledBack.status, 200)
  const afterRollback = await getJson(api, '/api/state')
  assert.equal(afterRollback.body.ontology.version, 'v1')

  const unknown = await postJson(api, '/api/evolution/evaluate', {
    candidateId: 'c-000000000000',
  })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, 'UNKNOWN_CANDIDATE')
  const invalidMutation = await postJson(api, '/api/evolution/propose', {
    mutation: { type: 'drop-table', synonym: 'x' },
  })
  assert.equal(invalidMutation.status, 400)
  assert.equal(invalidMutation.body.error.code, 'INVALID_MUTATION')
})

test('the dev evaluation endpoint and the blind holdout endpoint expose aggregate results only', async (t) => {
  const { kernel, api, runtime } = await startApi(new LexicalPlanner())
  t.after(async () => closeApi(kernel, api))

  const run = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(run.status, 200)
  assert.equal(run.body.run.ontologyVersion, 'v1')
  assert.equal(run.body.run.report.total, 11)
  assert.equal(run.body.run.report.passed, 10)

  const state = await getJson(api, '/api/state')
  assert.equal(state.body.dev.lastRun.report.passed, 10)
  assert.equal(state.body.holdout.configured, false)
  assert.equal('holdoutCases' in state.body, false)
  const failed = state.body.dev.lastRun.report.results.find((result: any) => !result.passed)
  assert.equal(failed.id, 'sales-overview')

  const unconfigured = await postJson(api, '/api/evals/holdout/run', {})
  assert.equal(unconfigured.status, 503)
  assert.equal(unconfigured.body.error.code, 'HOLDOUT_NOT_CONFIGURED')

  const holdout: LoadedHoldout = {
    set: parseHoldoutSet(
      JSON.stringify({
        name: 'unit-holdout',
        version: '1',
        cases: [
          {
            id: 'answerable-case',
            question: '2024年各区域的订单金额',
            category: 'aggregate',
            expected: commerceCases[0]!.expected,
          },
          {
            id: 'clarification-case',
            question: '2024年各区域的销售额',
            category: 'unanswerable',
            expectClarification: true,
            acceptableCodes: ['NO_METRIC'],
          },
        ],
      }),
    ),
    sha256: 'unit-holdout-sha256',
  }
  runtime.holdout = holdout
  const before = await getJson(api, '/api/state')
  assert.equal(before.body.holdout.configured, true)
  assert.equal(before.body.holdout.caseCount, 2)
  assert.equal(before.body.holdout.name, 'unit-holdout')

  const holdoutRun = await postJson(api, '/api/evals/holdout/run', {})
  assert.equal(holdoutRun.status, 200)
  assert.equal(holdoutRun.body.run.total, 2)
  assert.equal(holdoutRun.body.run.passed, 2)
  assert.deepEqual(holdoutRun.body.run.answerable, { total: 1, passed: 1 })
  assert.deepEqual(holdoutRun.body.run.clarification, { total: 1, passed: 1 })
  assert.equal('outcomes' in holdoutRun.body.run, false)
  assert.equal(JSON.stringify(holdoutRun.body).includes('2024年各区域'), false)

  const after = await getJson(api, '/api/state')
  assert.equal(after.body.holdout.lastRun.passed, 2)
  assert.equal(JSON.stringify(after.body.holdout).includes('2024年各区域'), false)
})
