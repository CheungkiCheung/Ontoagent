import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { LoadedHoldout } from '../src/domain/holdout.ts'
import { parseHoldoutSet } from '../src/engine/holdout.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { FileWorkspace } from '../src/engine/workspace.ts'
import { commerceCases } from '../src/examples/commerce.ts'
import { buildAuditTimeline, type AuditEvent } from '../src/platform/audit.ts'
import { startPlatformServer, type RunningPlatformServer } from '../src/platform/server.ts'
import { WorkspaceManager } from '../src/platform/workspaces.ts'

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

function assertNewestFirst(events: AuditEvent[]): void {
  for (let index = 1; index < events.length; index += 1) {
    assert.ok(
      Date.parse(events[index - 1]!.at) >= Date.parse(events[index]!.at),
      `event ${index} is newer than the event before it`,
    )
  }
}

test('audit timeline projects the ledger, dev history and schema certification as one read-only timeline', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ontoagent-audit-'))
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

  const runtime = manager.current()
  const workspace = () => new FileWorkspace(runtime.ctx.ontology.workspaceDir)
  const timeline = () => buildAuditTimeline(runtime)

  // An untouched workspace already has the published ontology in its ledger.
  const initial = timeline()
  assert.equal(initial.workspace.id, runtime.id)
  assert.equal(initial.workspace.name, runtime.name)
  assert.equal(initial.sourceHealth.status, 'certified')
  assert.equal(initial.counts.ledgerEvents, 1)
  assert.equal(initial.counts.devRuns, 0)
  assert.equal(initial.counts.events, 1)
  assert.equal(initial.events.length, 1)
  const published = initial.events[0]!
  assert.equal(published.id, 'ledger:0')
  assert.equal(published.source, 'ledger')
  assert.equal(published.category, 'ontology')
  assert.equal(published.tone, 'good')
  assert.match(published.title, /v1/)
  assert.ok(published.facts.includes('版本 v1'))
  assert.ok(published.facts.includes('原因：Initial platform onboarding'))

  // A development run is only in eval history; it adds an event without a
  // ledger entry, and reading the timeline never writes anything.
  const ledgerBeforeRead = workspace().readLedger().length
  const devRun = await postJson(api, '/api/evals/dev/run', {})
  assert.equal(devRun.status, 200)
  const afterDev = timeline()
  assert.equal(afterDev.counts.ledgerEvents, initial.counts.ledgerEvents)
  assert.equal(afterDev.counts.devRuns, 1)
  assert.equal(afterDev.counts.events, initial.counts.events + 1)
  assert.equal(workspace().readLedger().length, ledgerBeforeRead)
  assertNewestFirst(afterDev.events)
  const devEntry = runtime.evalHistory.find((entry) => entry.kind === 'dev')!
  const devEvents = afterDev.events.filter((event) => event.source === 'eval-history')
  assert.equal(devEvents.length, 1)
  const devEvent = devEvents[0]!
  assert.equal(devEvent.id, `eval:${devEntry.id}`)
  assert.equal(devEvent.title, '开发集评测 10/11')
  assert.equal(devEvent.category, 'evaluation')
  assert.equal(devEvent.tone, 'warn')
  assert.ok(devEvent.facts.some((fact) => fact.includes('本体版本 v1')))
  assert.ok(devEvent.facts.some((fact) => fact.includes('Lexical planner')))
  assert.ok(devEvent.facts.some((fact) => fact.startsWith('prompt ')))
  assert.ok(devEvent.facts.some((fact) => fact.includes(devEntry.config.datasetHash.slice(0, 12))))

  // Holdout runs are in eval history too. The timeline takes them from the
  // ledger only, so the aggregate row appears exactly once and never leaks a
  // question or expected value.
  const holdout: LoadedHoldout = {
    set: parseHoldoutSet(
      JSON.stringify({
        name: 'audit-holdout',
        version: '1',
        cases: [
          {
            id: 'audit-answerable',
            question: '2024年各区域的订单金额',
            category: 'aggregate',
            expected: commerceCases[0]!.expected,
          },
          {
            id: 'audit-clarification',
            question: '2024年各区域的销售额',
            category: 'unanswerable',
            expectClarification: true,
            acceptableCodes: ['NO_METRIC'],
          },
        ],
      }),
    ),
    sha256: 'audit-holdout-sha256-deadbeef',
  }
  runtime.holdout = holdout
  const holdoutRun = await postJson(api, '/api/evals/holdout/run', {})
  assert.equal(holdoutRun.status, 200)
  assert.equal(holdoutRun.body.run.passed, 2)
  const afterHoldout = timeline()
  assert.equal(afterHoldout.counts.devRuns, 1)
  assert.equal(afterHoldout.counts.ledgerEvents, afterDev.counts.ledgerEvents + 1)
  const holdoutEvents = afterHoldout.events.filter(
    (event) => event.source === 'ledger' && event.category === 'evaluation',
  )
  assert.equal(holdoutEvents.length, 1)
  const holdoutEvent = holdoutEvents[0]!
  assert.ok(holdoutEvent.title.includes('盲留出集评测 2/2'))
  assert.equal(holdoutEvent.tone, 'good')
  assert.ok(holdoutEvent.detail.includes('可答 1/1'))
  assert.ok(holdoutEvent.detail.includes('正确澄清 1/1'))
  assert.ok(holdoutEvent.detail.includes('执行错误 0'))
  assert.ok(holdoutEvent.facts.some((fact) => fact.includes('题集哈希')))
  assert.ok(holdoutEvent.facts.some((fact) => fact.includes(holdout.sha256.slice(0, 12))))
  assert.ok(holdoutEvent.facts.some((fact) => fact.includes('本体版本 v1')))
  assert.equal(runtime.evalHistory.filter((entry) => entry.kind === 'holdout').length, 1)
  assert.equal(JSON.stringify(afterHoldout).includes('2024年各区域'), false)

  // Candidate lifecycle: proposal, extra evidence, evaluation, promotion and
  // rollback all become readable events with before/after and version facts.
  const mutation = { type: 'add-metric-synonym', metric: 'revenue', synonym: '销售额' } as const
  const proposed = await postJson(api, '/api/evolution/propose', {
    mutation,
    reason: '审计测试：业务方使用「销售额」。',
    evidence: ['audit-proposal-evidence'],
  })
  assert.equal(proposed.status, 200)
  const candidateId = proposed.body.candidate.id as string
  const moreEvidence = await postJson(api, '/api/evolution/propose', {
    mutation,
    reason: '审计测试：业务方使用「销售额」。',
    evidence: ['audit-extra-evidence'],
  })
  assert.equal(moreEvidence.status, 200)
  assert.equal(moreEvidence.body.candidate.id, candidateId)
  const evaluated = await postJson(api, '/api/evolution/evaluate', { candidateId })
  assert.equal(evaluated.status, 200)
  assert.equal(evaluated.body.candidate.state, 'passed')
  const promoted = await postJson(api, '/api/evolution/promote', { candidateId })
  assert.equal(promoted.status, 200)
  assert.equal(promoted.body.ontology.version, 'v2')
  const rolledBack = await postJson(api, '/api/evolution/rollback', {
    version: 'v1',
    reason: '审计回滚：复核后暂时撤回。',
  })
  assert.equal(rolledBack.status, 200)

  const afterEvolution = timeline()
  const proposedEvent = afterEvolution.events.find((event) => event.title === '提出候选变更')!
  assert.equal(proposedEvent.category, 'evolution')
  assert.ok(proposedEvent.detail.includes('为指标「revenue」添加同义词「销售额」'))
  assert.ok(proposedEvent.facts.includes(`候选 ${candidateId}`))
  assert.ok(proposedEvent.facts.includes('证据：audit-proposal-evidence'))
  const evidenceEvent = afterEvolution.events.find((event) => event.title === '补充候选证据')!
  assert.ok(evidenceEvent.detail.includes('追加 1 条证据'))
  assert.ok(evidenceEvent.facts.includes('证据：audit-extra-evidence'))
  const candidateEvalEvent = afterEvolution.events.find((event) => event.title === '候选评测：通过')!
  assert.ok(candidateEvalEvent.detail.includes('10/11 → 11/11'))
  assert.ok(candidateEvalEvent.facts.includes('判定 passed'))
  assert.ok(candidateEvalEvent.facts.includes('评测前 10/11'))
  assert.ok(candidateEvalEvent.facts.includes('评测后 11/11'))
  assert.equal(candidateEvalEvent.tone, 'good')
  const promotedEvent = afterEvolution.events.find((event) => event.title === '发布本体 v1 → v2')!
  assert.ok(promotedEvent.detail.includes('v1'))
  assert.ok(promotedEvent.facts.includes('版本 v1 → v2'))
  assert.equal(promotedEvent.tone, 'good')
  const rollbackEvent = afterEvolution.events.find((event) => event.title === '回滚本体 v2 → v1')!
  assert.ok(rollbackEvent.detail.includes('审计回滚：复核后暂时撤回。'))
  assert.ok(rollbackEvent.facts.includes('原因：审计回滚：复核后暂时撤回。'))
  assert.equal(rollbackEvent.tone, 'warn')
  assert.ok(afterEvolution.events.some((event) => event.title === '激活本体 v1'))

  // Changing the dev set invalidates a passed candidate and records the added
  // and removed case, each as its own dataset event.
  const secondPropose = await postJson(api, '/api/evolution/propose', {
    mutation,
    reason: '审计测试：再次验证。',
    evidence: ['audit-second-attempt'],
  })
  assert.equal(secondPropose.status, 200)
  const secondCandidateId = secondPropose.body.candidate.id as string
  assert.notEqual(secondCandidateId, candidateId)
  const secondEval = await postJson(api, '/api/evolution/evaluate', { candidateId: secondCandidateId })
  assert.equal(secondEval.status, 200)
  assert.equal(secondEval.body.candidate.state, 'passed')
  const added = await postJson(api, '/api/dev/cases', {
    question: '审计测试新增的开发题',
    expected: [{ revenue: 1 }],
  })
  assert.equal(added.status, 200)
  const addedCase = added.body.cases.find(
    (testCase: { question: string }) => testCase.question === '审计测试新增的开发题',
  )
  assert.ok(addedCase)
  const removed = await postJson(api, '/api/dev/cases/delete', { caseId: addedCase.id })
  assert.equal(removed.status, 200)

  const afterCases = timeline()
  const invalidatedEvent = afterCases.events.find((event) => event.title === '候选评测失效')!
  assert.ok(invalidatedEvent.detail.includes(secondCandidateId))
  assert.ok(invalidatedEvent.detail.includes('passed'))
  assert.equal(invalidatedEvent.tone, 'warn')
  const addCaseEvent = afterCases.events.find((event) => event.title === '添加开发题')!
  assert.ok(addCaseEvent.facts.includes(`题目 ${addedCase.id}`))
  assert.ok(addCaseEvent.detail.includes('当前共 12 条'))
  const removeCaseEvent = afterCases.events.find((event) => event.title === '移除开发题')!
  assert.ok(removeCaseEvent.detail.includes('当前共 11 条'))
  assert.equal(afterCases.counts.devRuns, 1)

  // Drift is evidence too: /api/audit still answers while the source is
  // drifted, and recertification records the operator plus the given note.
  const source = runtime.ctx.source.databasePath
  const additive = new DatabaseSync(source)
  additive.exec('ALTER TABLE customers ADD COLUMN audit_note TEXT')
  additive.close()
  const driftedAudit = await getJson(api, '/api/audit')
  assert.equal(driftedAudit.status, 200)
  assert.equal(driftedAudit.body.sourceHealth.status, 'drifted')
  assert.ok(driftedAudit.body.sourceHealth.changedTables.includes('customers'))

  const recertified = await postJson(api, '/api/schema/recertify', {
    note: '审计复核：新增可选列。',
  })
  assert.equal(recertified.status, 200)
  const recertifyRows = workspace()
    .readLedger()
    .filter((entry) => entry.type === 'schema/recertified')
  const recertifyRow = recertifyRows[recertifyRows.length - 1]!
  assert.equal(recertifyRow.operator, 'local-admin')
  assert.equal(recertifyRow.note, '审计复核：新增可选列。')
  const afterRecertify = timeline()
  const recertifyEvent = afterRecertify.events.find((event) => event.title === '源结构重新认证')!
  assert.equal(recertifyEvent.category, 'source')
  assert.equal(recertifyEvent.tone, 'good')
  assert.ok(recertifyEvent.detail.includes('审计复核：新增可选列。'))
  assert.ok(recertifyEvent.detail.includes('local-admin'))
  assert.ok(recertifyEvent.facts.includes('操作者：local-admin'))
  assert.ok(recertifyEvent.facts.includes('备注：审计复核：新增可选列。'))
  assert.ok(recertifyEvent.facts.includes('本体版本 v1'))
  assert.ok(
    recertifyEvent.facts.some((fact) => fact.includes(String(recertifyRow.previousFingerprint).slice(0, 12))),
  )
  assert.ok(recertifyEvent.facts.some((fact) => fact.includes(String(recertifyRow.fingerprint).slice(0, 12))))
  assert.equal(afterRecertify.sourceHealth.status, 'certified')

  // Break the source, confirm drift is visible but not a ledger event, then
  // redraft from source and check the operator and note on that new row.
  const breaking = new DatabaseSync(source)
  breaking.exec('ALTER TABLE customers DROP COLUMN region')
  breaking.close()
  const brokenAudit = await getJson(api, '/api/audit')
  assert.equal(brokenAudit.status, 200)
  assert.equal(brokenAudit.body.sourceHealth.status, 'drifted')
  assert.ok(brokenAudit.body.sourceHealth.compatibilityIssues.length > 0)
  assert.equal(brokenAudit.body.counts.ledgerEvents, afterRecertify.counts.ledgerEvents)

  const redrafted = await postJson(api, '/api/schema/redraft', {})
  assert.equal(redrafted.status, 200)
  const redraftRows = workspace()
    .readLedger()
    .filter((entry) => entry.type === 'schema/redraft_from_source')
  const redraftRow = redraftRows[redraftRows.length - 1]!
  assert.equal(redraftRow.operator, 'local-admin')
  assert.ok(typeof redraftRow.note === 'string' && redraftRow.note.length > 0)
  const afterRedraft = timeline()
  const redraftEvent = afterRedraft.events.find((event) => event.title === '从当前源重建草稿')!
  assert.equal(redraftEvent.category, 'source')
  assert.ok(redraftEvent.detail.includes('local-admin'))
  assert.ok(redraftEvent.facts.includes('操作者：local-admin'))
  assert.ok(redraftEvent.facts.includes(`备注：${redraftRow.note}`))
  assert.equal(afterRedraft.sourceHealth.status, 'drifted')
  assert.equal(afterRedraft.sourceHealth.status, brokenAudit.body.sourceHealth.status)

  // Every currently known ledger type has a readable title and category; none
  // of them falls into the unknown bucket.
  const knownTitles = [
    '发布本体 v1',
    '激活本体 v1',
    '提出候选变更',
    '补充候选证据',
    '候选评测：通过',
    '发布本体 v1 → v2',
    '候选评测失效',
    '回滚本体 v2 → v1',
    '盲留出集评测 2/2',
    '添加开发题',
    '移除开发题',
    '源结构重新认证',
    '从当前源重建草稿',
  ]
  for (const title of knownTitles) {
    assert.ok(
      afterRedraft.events.some((event) => event.title === title),
      `missing readable event for ${title}`,
    )
  }
  assert.equal(afterRedraft.events.some((event) => event.category === 'other'), false)
  assert.deepEqual(
    [...new Set(afterRedraft.events.map((event) => event.category))].sort(),
    ['dataset', 'evaluation', 'evolution', 'ontology', 'source'],
  )

  // An unknown future event falls back safely: raw type, field names only,
  // no nested values and no crash.
  workspace().appendLedger({
    type: 'future/something_new',
    actor: 'audit-test',
    nested: { question: 'never read' },
  })
  const withUnknown = timeline()
  const unknown = withUnknown.events.find((event) => event.category === 'other')!
  assert.equal(unknown.source, 'ledger')
  assert.equal(unknown.tone, 'neutral')
  assert.ok(unknown.title.includes('future/something_new'))
  assert.ok(unknown.detail.includes('future/something_new'))
  assert.ok(unknown.facts.includes('原始类型 future/something_new'))
  assert.ok(unknown.facts.includes('字段 nested'))
  assert.equal(JSON.stringify(unknown).includes('never read'), false)
  assert.equal(withUnknown.counts.ledgerEvents, afterRedraft.counts.ledgerEvents + 1)
  assert.equal(withUnknown.counts.events, withUnknown.counts.ledgerEvents + withUnknown.counts.devRuns)
  assert.equal(withUnknown.events.length, withUnknown.counts.events)
  assertNewestFirst(withUnknown.events)

  // The HTTP response is the same projection, works under the lexical
  // planner, answers while drifted, and never exposes holdout questions.
  const apiAudit = await getJson(api, '/api/audit')
  assert.equal(apiAudit.status, 200)
  assert.equal(apiAudit.body.workspace.id, runtime.id)
  assert.equal(apiAudit.body.sourceHealth.status, 'drifted')
  assert.equal(apiAudit.body.counts.events, withUnknown.counts.events)
  assert.equal(apiAudit.body.events.length, withUnknown.counts.events)
  assert.equal(JSON.stringify(apiAudit.body).includes('2024年各区域'), false)
  assert.equal(JSON.stringify(apiAudit.body).includes('never read'), false)
  assertNewestFirst(apiAudit.body.events)
})
