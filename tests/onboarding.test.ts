import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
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

test('an uploaded SQLite source becomes a reviewable draft and only publishes after approval', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ontoagent-onboarding-'))
  const sourcePath = join(root, 'inventory.sqlite')
  const db = new DatabaseSync(sourcePath)
  db.exec(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL
    );
    CREATE TABLE stock_moves (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL,
      moved_on TEXT NOT NULL,
      warehouse TEXT NOT NULL
    );
    INSERT INTO products (id, name, category) VALUES (1, 'Widget', 'hardware'), (2, 'Gadget', 'hardware');
    INSERT INTO stock_moves (id, product_id, quantity, moved_on, warehouse)
      VALUES (1, 1, 12, '2024-02-03', 'east'), (2, 2, 7, '2024-03-04', 'west');
  `)
  db.close()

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

  const initial = await getJson(api, '/api/state')
  assert.equal(initial.status, 200)
  assert.equal(initial.body.workspace.name, 'Commerce demo')
  assert.equal(initial.body.workspaces.length, 1)
  assert.equal(initial.body.ontology.version, 'v1')
  assert.equal(initial.body.onboarding, null)
  const demoId = initial.body.workspace.id as string

  const invalid = await postJson(api, '/api/workspaces', {
    name: 'Not a database',
    fileName: 'broken.sqlite',
    dataBase64: Buffer.from('this is not sqlite').toString('base64'),
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'INVALID_SQLITE')
  const corrupt = await postJson(api, '/api/workspaces', {
    name: 'Corrupt header',
    fileName: 'corrupt.sqlite',
    dataBase64: Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.from('not a real database')]).toString('base64'),
  })
  assert.equal(corrupt.status, 400)
  assert.equal(corrupt.body.error.code, 'INVALID_SQLITE')
  assert.equal((await getJson(api, '/api/state')).body.workspaces.length, 1)

  const walPath = join(root, 'wal.sqlite')
  const wal = new DatabaseSync(walPath)
  wal.exec('PRAGMA journal_mode=WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES (\'pending\');')
  const walBytes = readFileSync(walPath)
  wal.close()
  const walUpload = await postJson(api, '/api/workspaces', {
    name: 'WAL source',
    fileName: 'wal.sqlite',
    dataBase64: walBytes.toString('base64'),
  })
  assert.equal(walUpload.status, 400)
  assert.equal(walUpload.body.error.code, 'UNSUPPORTED_WAL')

  const uploaded = await postJson(api, '/api/workspaces', {
    name: 'Inventory QA',
    fileName: 'inventory.sqlite',
    dataBase64: readFileSync(sourcePath).toString('base64'),
  })
  assert.equal(uploaded.status, 200)
  assert.equal(uploaded.body.workspace.name, 'Inventory QA')
  assert.equal(uploaded.body.hasDraft, true)
  const inventoryId = uploaded.body.workspace.id as string
  assert.notEqual(inventoryId, demoId)

  const draftState = await getJson(api, '/api/state')
  assert.equal(draftState.body.workspace.id, inventoryId)
  assert.equal(draftState.body.ontology, null)
  assert.ok(draftState.body.onboarding)
  const noPublishedVersionYet = await getJson(api, '/api/ontology')
  assert.equal(noPublishedVersionYet.status, 404)
  const draftAsk = await postJson(api, '/api/ask', { question: 'What is the quantity sum?' })
  assert.equal(draftAsk.status, 200)
  assert.equal(draftAsk.body.status, 'error')
  assert.equal(draftAsk.body.code, 'NO_ONTOLOGY')
  const draftEval = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(draftEval.status, 409)
  assert.equal(draftEval.body.error.code, 'NO_ONTOLOGY')
  assert.ok(Object.keys(draftState.body.onboarding.body.entities).includes('products'))
  assert.ok(Object.keys(draftState.body.onboarding.body.entities).includes('stock_moves'))
  assert.equal(draftState.body.workspaces.length, 2)
  assert.equal(draftState.body.workspaces.find((item: any) => item.id === inventoryId).hasDraft, true)
  assert.equal(draftState.body.workspaces.find((item: any) => item.id === demoId).isActive, false)

  const edited = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'metric', name: 'stock_moves_quantity_sum' },
    patch: {
      label: '库存数量合计',
      description: '人工确认的库存数量口径',
      synonyms: ['库存量', 'quantity sum'],
    },
  })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.draft.body.metrics.stock_moves_quantity_sum.label, '库存数量合计')
  assert.deepEqual(edited.body.draft.body.metrics.stock_moves_quantity_sum.synonyms, ['库存量', 'quantity sum'])
  assert.ok(
    edited.body.draft.body.metrics.stock_moves_quantity_sum.evidence.some(
      (item: any) => item.source === 'onboarding-review',
    ),
  )
  const definitionEdited = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'metric', name: 'products_count' },
    patch: { agg: 'sum', property: 'id' },
  })
  assert.equal(definitionEdited.status, 200)
  assert.equal(definitionEdited.body.draft.body.metrics.products_count.agg, 'sum')
  assert.equal(definitionEdited.body.draft.body.metrics.products_count.property, 'id')
  const entityEdited = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'entity', name: 'products' },
    patch: { label: '产品', synonyms: ['货品'] },
  })
  assert.equal(entityEdited.status, 200)
  assert.equal(entityEdited.body.draft.body.entities.products.label, '产品')
  const propertyEdited = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'property', entity: 'products', property: 'name' },
    patch: { label: '产品名称', synonyms: ['商品名'] },
  })
  assert.equal(propertyEdited.status, 200)
  assert.equal(propertyEdited.body.draft.body.entities.products.properties.name.label, '产品名称')
  const invalidLabel = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'entity', name: 'products' },
    patch: { label: '   ' },
  })
  assert.equal(invalidLabel.status, 400)
  assert.equal(invalidLabel.body.error.code, 'INVALID_PATCH')
  const invalidMetric = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'metric', name: 'stock_moves_count' },
    patch: { agg: 'sum' },
  })
  assert.equal(invalidMetric.status, 400)
  assert.equal(invalidMetric.body.error.code, 'INVALID_METRIC')
  const unknownTarget = await postJson(api, '/api/onboarding/draft', {
    target: { kind: 'metric', name: 'does_not_exist' },
    patch: { label: 'x' },
  })
  assert.equal(unknownTarget.status, 400)
  assert.equal(unknownTarget.body.error.code, 'UNKNOWN_TARGET')

  const duplicate = await postJson(api, '/api/workspaces', {
    name: 'Inventory QA',
    fileName: 'inventory.sqlite',
    dataBase64: readFileSync(sourcePath).toString('base64'),
  })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.error.code, 'DUPLICATE_NAME')

  const draftReader = new WorkspaceManager({
    dataDir: join(root, 'platform'),
    planner: new LexicalPlanner(),
    plannerInfo: { label: 'Lexical planner' },
  })
  await draftReader.initialize()
  try {
    assert.equal(draftReader.current().id, inventoryId)
    assert.ok(draftReader.current().draft)
    assert.equal(draftReader.current().draft?.body.metrics.stock_moves_quantity_sum?.label, '库存数量合计')
    assert.equal(draftReader.current().ctx.ontology.current, undefined)
  } finally {
    await draftReader.dispose()
  }

  const published = await postJson(api, '/api/onboarding/publish', {})
  assert.equal(published.status, 200)
  assert.equal(published.body.ontology.version, 'v1')

  const publishedState = await getJson(api, '/api/state')
  assert.equal(publishedState.body.ontology.version, 'v1')
  assert.equal(publishedState.body.onboarding, null)
  assert.equal(publishedState.body.workspaces.find((item: any) => item.id === inventoryId).ontologyVersion, 'v1')
  assert.equal(publishedState.body.workspaces.find((item: any) => item.id === inventoryId).hasDraft, false)
  assert.equal(publishedState.body.dev.cases.length, 0)
  assert.ok(publishedState.body.suggestions.length > 0)
  const publishedOntology = await getJson(api, '/api/ontology')
  assert.equal(publishedOntology.body.ontology.metrics.stock_moves_quantity_sum.label, '库存数量合计')
  assert.equal(publishedOntology.body.ontology.entities.products.label, '产品')
  assert.equal(publishedOntology.body.ontology.entities.products.properties.name.label, '产品名称')
  assert.ok(
    publishedOntology.body.ontology.metrics.stock_moves_quantity_sum.evidence.some(
      (item: any) => item.source === 'onboarding-review',
    ),
  )
  const noCasesEval = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(noCasesEval.status, 409)
  assert.equal(noCasesEval.body.error.code, 'NO_DEV_CASES')

  const firstCase = await postJson(api, '/api/dev/cases', {
    question: '库存数量合计 是多少？',
    expected: [{ stock_moves_quantity_sum: 19 }],
  })
  assert.equal(firstCase.status, 200)
  assert.equal(firstCase.body.cases.length, 1)
  const secondCase = await postJson(api, '/api/dev/cases', {
    question: 'How many products are there?',
    expected: [{ products_count: 3 }],
  })
  assert.equal(secondCase.status, 200)
  const thirdCase = await postJson(api, '/api/dev/cases', {
    question: 'What is the inventory turnover?',
    expectClarification: true,
    acceptableCodes: ['NO_METRIC'],
  })
  assert.equal(thirdCase.status, 200)
  assert.equal(thirdCase.body.cases.length, 3)
  const duplicateCase = await postJson(api, '/api/dev/cases', {
    question: '库存数量合计 是多少？',
    expected: [{ stock_moves_quantity_sum: 19 }],
  })
  assert.equal(duplicateCase.status, 409)
  assert.equal(duplicateCase.body.error.code, 'DUPLICATE_CASE')
  const missingExpectation = await postJson(api, '/api/dev/cases', { question: 'no expectation' })
  assert.equal(missingExpectation.status, 400)
  assert.equal(missingExpectation.body.error.code, 'INVALID_CASE')

  const inventoryDevRun = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(inventoryDevRun.status, 200)
  assert.equal(inventoryDevRun.body.run.report.total, 3)
  assert.equal(inventoryDevRun.body.run.report.passed, 2)
  const historyAfterDev = await getJson(api, '/api/state')
  assert.equal(historyAfterDev.body.evalHistory.length, 1)
  assert.equal(historyAfterDev.body.evalHistory[0].kind, 'dev')
  assert.equal(historyAfterDev.body.evalHistory[0].total, 3)
  assert.equal(historyAfterDev.body.evalHistory[0].passed, 2)
  assert.equal(historyAfterDev.body.evalHistory[0].config.datasetHash.length, 64)
  assert.equal(historyAfterDev.body.evalHistory[0].report.results.length, 3)
  const secondCaseId = thirdCase.body.cases.find(
    (testCase: any) => testCase.question === 'How many products are there?',
  ).id as string
  assert.ok(
    inventoryDevRun.body.run.report.results.some(
      (result: any) => result.id === secondCaseId && result.passed === false,
    ),
  )

  const candidate = await postJson(api, '/api/evolution/propose', {
    mutation: { type: 'add-metric-synonym', metric: 'products_count', synonym: 'products' },
    reason: 'users ask how many products there are',
    evidence: ['dev-case:How many products are there?'],
  })
  assert.equal(candidate.status, 200)
  const candidateId = candidate.body.candidate.id as string
  const evaluated = await postJson(api, '/api/evolution/evaluate', { candidateId })
  assert.equal(evaluated.status, 200)
  assert.equal(evaluated.body.candidate.state, 'passed')
  assert.equal(evaluated.body.candidate.before.passed, 2)
  assert.equal(evaluated.body.candidate.after.passed, 3)
  assert.deepEqual(evaluated.body.candidate.improvements, [secondCaseId])
  assert.deepEqual(evaluated.body.candidate.regressions, [])

  const lateCase = await postJson(api, '/api/dev/cases', {
    question: 'Products count 是多少？',
    expected: [{ products_count: 3 }],
  })
  assert.equal(lateCase.status, 200)
  const afterLateCase = await getJson(api, '/api/state')
  assert.equal(afterLateCase.body.dev.lastRun, null)
  assert.equal(afterLateCase.body.evalHistory.length, 1)
  assert.equal(
    afterLateCase.body.candidates.find((item: any) => item.id === candidateId)?.state,
    'proposed',
  )

  const invalidHoldout = await postJson(api, '/api/evals/holdout/bind', {
    dataBase64: Buffer.from(JSON.stringify({ name: 'invalid', version: '1', cases: [] })).toString('base64'),
  })
  assert.equal(invalidHoldout.status, 400)
  assert.equal(invalidHoldout.body.error.code, 'INVALID_HOLDOUT')

  const holdoutText = JSON.stringify({
    name: 'inventory-smoke-holdout',
    version: '1',
    createdAt: '2026-12-16',
    cases: [
      {
        id: 'ho-quantity',
        question: '库存数量合计 是多少？',
        category: 'answerable',
        expected: [{ stock_moves_quantity_sum: 19 }],
      },
      {
        id: 'ho-turnover',
        question: 'What is the inventory turnover?',
        category: 'unanswerable',
        expectClarification: true,
        acceptableCodes: ['NO_METRIC'],
      },
    ],
  })
  const boundHoldout = await postJson(api, '/api/evals/holdout/bind', {
    dataBase64: Buffer.from(holdoutText).toString('base64'),
  })
  assert.equal(boundHoldout.status, 200)
  assert.equal(boundHoldout.body.holdout.name, 'inventory-smoke-holdout')
  assert.equal(boundHoldout.body.holdout.caseCount, 2)
  const configuredState = await getJson(api, '/api/state')
  assert.equal(configuredState.body.holdout.configured, true)
  assert.equal(configuredState.body.holdout.caseCount, 2)
  assert.equal(JSON.stringify(configuredState.body.holdout).includes('库存数量合计'), false)

  const inventoryHoldoutRun = await postJson(api, '/api/evals/holdout/run', {})
  assert.equal(inventoryHoldoutRun.status, 200)
  assert.equal(inventoryHoldoutRun.body.run.total, 2)
  assert.equal(inventoryHoldoutRun.body.run.passed, 2)
  assert.equal(inventoryHoldoutRun.body.run.answerable.total, 1)
  assert.equal(inventoryHoldoutRun.body.run.clarification.total, 1)
  assert.equal(JSON.stringify(inventoryHoldoutRun.body).includes('库存数量合计'), false)
  const historyAfterHoldout = await getJson(api, '/api/state')
  assert.equal(historyAfterHoldout.body.evalHistory[0].kind, 'holdout')
  assert.equal(historyAfterHoldout.body.evalHistory[0].config.datasetHash, boundHoldout.body.holdout.sha256)
  assert.equal(historyAfterHoldout.body.evalHistory[0].summary.total, 2)
  assert.equal(historyAfterHoldout.body.evalHistory[0].report, undefined)

  const failedAsk = await postJson(api, '/api/ask', {
    question: 'How many products are there?',
  })
  assert.equal(failedAsk.status, 200)
  assert.equal(failedAsk.body.status, 'needs-clarification')
  assert.equal(failedAsk.body.code, 'NO_METRIC')
  const failuresState = await getJson(api, '/api/state')
  assert.equal(failuresState.body.failures.length, 1)
  const failure = failuresState.body.failures[0]
  assert.equal(failure.question, 'How many products are there?')
  assert.equal(failure.status, 'needs-clarification')
  assert.equal(failure.code, 'NO_METRIC')
  assert.equal(failure.suggestion.mutation.type, 'add-metric-synonym')
  assert.equal(failure.suggestion.mutation.metric, 'products_count')
  assert.equal(failure.suggestion.mutation.synonym, 'products')

  const proposedFromFailure = await postJson(api, '/api/failures/propose', {
    failureId: failure.id,
  })
  assert.equal(proposedFromFailure.status, 200)
  assert.equal(proposedFromFailure.body.candidate.id, candidateId)
  assert.ok(
    proposedFromFailure.body.candidate.evidence.includes(`failure:${failure.id}`),
  )
  const fromFailureEval = await postJson(api, '/api/evolution/evaluate', { candidateId })
  assert.equal(fromFailureEval.status, 200)
  assert.equal(fromFailureEval.body.candidate.state, 'passed')
  assert.equal(fromFailureEval.body.candidate.before.passed, 3)
  assert.equal(fromFailureEval.body.candidate.after.passed, 4)
  const linkedState = await getJson(api, '/api/state')
  assert.equal(linkedState.body.failures[0].lastCandidateId, candidateId)

  const dismissed = await postJson(api, '/api/failures/dismiss', { failureId: failure.id })
  assert.equal(dismissed.status, 200)
  assert.equal((await getJson(api, '/api/state')).body.failures.length, 0)

  const asked = await postJson(api, '/api/ask', { question: 'What is the quantity sum?' })
  assert.equal(asked.status, 200)
  assert.equal(asked.body.status, 'answered')
  assert.equal(asked.body.rows[0].stock_moves_quantity_sum, 19)
  const wrongAnswer = await postJson(api, '/api/failures', {
    question: 'What is the quantity sum?',
  })
  assert.equal(wrongAnswer.status, 200)
  const wrongState = await getJson(api, '/api/state')
  assert.equal(wrongState.body.failures.length, 1)
  assert.equal(wrongState.body.failures[0].status, 'wrong-answer')

  const stockAsk = await postJson(api, '/api/ask', {
    question: 'How many stock moves are there?',
  })
  assert.equal(stockAsk.status, 200)
  assert.equal(stockAsk.body.status, 'needs-clarification')
  assert.equal(stockAsk.body.code, 'NO_METRIC')
  const stockState = await getJson(api, '/api/state')
  const stockFailure = stockState.body.failures.find(
    (item: any) => item.question === 'How many stock moves are there?',
  )
  assert.ok(stockFailure)
  assert.equal(stockFailure.suggestion.mutation.metric, 'stock_moves_count')
  assert.equal(stockFailure.suggestion.mutation.synonym, 'stock_moves')

  const previewed = await postJson(api, '/api/failures/preview', {
    failureId: stockFailure.id,
  })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.preview.status, 'answered')
  assert.ok('stock_moves_count' in previewed.body.preview.rows[0])

  const confirmedCase = await postJson(api, '/api/dev/cases', {
    question: 'How many stock moves are there?',
    expected: previewed.body.preview.rows,
  })
  assert.equal(confirmedCase.status, 200)
  assert.equal(confirmedCase.body.cases.length, 5)
  const stockCandidate = await postJson(api, '/api/failures/propose', {
    failureId: stockFailure.id,
  })
  assert.equal(stockCandidate.status, 200)
  const stockEval = await postJson(api, '/api/evolution/evaluate', {
    candidateId: stockCandidate.body.candidate.id,
  })
  assert.equal(stockEval.status, 200)
  assert.equal(stockEval.body.candidate.state, 'passed')
  assert.equal(stockEval.body.candidate.before.passed, 3)
  assert.equal(stockEval.body.candidate.after.passed, 4)

  const definitionCandidate = await postJson(api, '/api/evolution/propose', {
    mutation: {
      type: 'set-metric-definition',
      metric: 'stock_moves_quantity_sum',
      definition: { agg: 'max', property: 'quantity' },
    },
    reason: 'test: a metric-definition change must still pass the gate',
    evidence: ['test:definition-change'],
  })
  assert.equal(definitionCandidate.status, 200)
  assert.equal(definitionCandidate.body.candidate.mutation.definition.agg, 'max')
  const definitionEval = await postJson(api, '/api/evolution/evaluate', {
    candidateId: definitionCandidate.body.candidate.id,
  })
  assert.equal(definitionEval.status, 200)
  assert.equal(definitionEval.body.candidate.state, 'rejected')
  assert.ok(definitionEval.body.candidate.regressions.includes(firstCase.body.cases[0].id))
  const invalidDefinition = await postJson(api, '/api/evolution/propose', {
    mutation: {
      type: 'set-metric-definition',
      metric: 'stock_moves_quantity_sum',
      definition: { agg: 'sum', property: 'not_a_field' },
    },
  })
  assert.equal(invalidDefinition.status, 400)
  assert.equal(invalidDefinition.body.error.code, 'INVALID_MUTATION')

  const switched = await postJson(api, '/api/workspaces/activate', { workspaceId: demoId })
  assert.equal(switched.status, 200)
  const demoState = await getJson(api, '/api/state')
  assert.equal(demoState.body.workspace.id, demoId)
  assert.equal(demoState.body.ontology.version, 'v1')
  assert.equal(demoState.body.onboarding, null)
  assert.equal(demoState.body.holdout.configured, false)

  const noDraft = await postJson(api, '/api/onboarding/publish', {})
  assert.equal(noDraft.status, 409)
  assert.equal(noDraft.body.error.code, 'NO_DRAFT')

  const demoDevRun = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(demoDevRun.status, 200)
  assert.equal(demoDevRun.body.run.report.passed, 10)
  const demoAsk = await postJson(api, '/api/ask', { question: '2024年各区域的订单金额' })
  assert.equal(demoAsk.status, 200)
  assert.equal(demoAsk.body.status, 'answered')

  const reopened = new WorkspaceManager({
    dataDir: join(root, 'platform'),
    planner: new LexicalPlanner(),
    plannerInfo: { label: 'Lexical planner' },
  })
  await reopened.initialize()
  try {
    assert.equal(reopened.current().id, demoId)
    assert.equal(reopened.current().ctx.ontology.current?.version, 'v1')
    assert.equal(reopened.current().lastDevRun?.report.passed, 10)
    assert.equal(reopened.current().recentAsks[0]?.question, '2024年各区域的订单金额')
    const listings = await reopened.list()
    assert.equal(listings.length, 2)
    assert.equal(listings.find((item) => item.id === inventoryId)?.ontologyVersion, 'v1')
    const inventoryReloaded = await reopened.activate(inventoryId)
    assert.equal(inventoryReloaded.holdout?.set.name, 'inventory-smoke-holdout')
    assert.equal(inventoryReloaded.holdout?.set.cases.length, 2)
    assert.equal(inventoryReloaded.cases.length, 5)
    assert.equal(inventoryReloaded.evalHistory.length, 2)
    await reopened.activate(demoId)
  } finally {
    await reopened.dispose()
  }

  const activatedForDelete = await postJson(api, '/api/workspaces/activate', { workspaceId: inventoryId })
  assert.equal(activatedForDelete.status, 200)
  const deleted = await postJson(api, '/api/workspaces/delete', { workspaceId: inventoryId })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.workspace.id, demoId)
  const afterDelete = await getJson(api, '/api/state')
  assert.equal(afterDelete.body.workspace.id, demoId)
  assert.equal(afterDelete.body.workspaces.length, 1)
  assert.equal(existsSync(join(root, 'platform', 'workspaces', inventoryId)), false)

  const protectedDemo = await postJson(api, '/api/workspaces/delete', { workspaceId: demoId })
  assert.equal(protectedDemo.status, 409)
  assert.equal(protectedDemo.body.error.code, 'PROTECTED_WORKSPACE')

  const afterDeleteReader = new WorkspaceManager({
    dataDir: join(root, 'platform'),
    planner: new LexicalPlanner(),
    plannerInfo: { label: 'Lexical planner' },
  })
  await afterDeleteReader.initialize()
  try {
    assert.equal(afterDeleteReader.current().id, demoId)
    assert.equal((await afterDeleteReader.list()).length, 1)
  } finally {
    await afterDeleteReader.dispose()
  }
})
