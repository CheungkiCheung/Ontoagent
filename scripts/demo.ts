import { rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AskResult } from '../src/domain/agent.ts'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { FileWorkspace } from '../src/engine/workspace.ts'
import { commerceCases, commerceHints, seedCommerceDatabase } from '../src/examples/commerce.ts'
import { bootDataAgentKernel } from '../src/kernel/index.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const demoDir = resolve(repoRoot, '.ontoagent', 'demo')
const relativeDemo = relative(repoRoot, demoDir)
if (relativeDemo.startsWith('..') || isAbsolute(relativeDemo) || relativeDemo !== `.ontoagent${sep}demo`) {
  throw new Error(`Refusing to reset a demo directory outside the workspace: ${demoDir}`)
}

rmSync(demoDir, { recursive: true, force: true })
const databasePath = join(demoDir, 'commerce.sqlite')
const workspaceDir = join(demoDir, 'workspace')
seedCommerceDatabase(databasePath)

const ctx = await bootDataAgentKernel({
  workspaceDir,
  databasePath,
  cases: commerceCases,
  now: () => new Date().toISOString(),
})

function formatValue(value: unknown): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100)
  }
  return String(value)
}

function printResult(result: AskResult): void {
  console.log(`\n> ${result.question}`)
  if (result.status === 'needs-clarification') {
    console.log(`  needs clarification [${result.code}]: ${result.message}`)
    if (result.hint) console.log(`  hint: ${result.hint}`)
    return
  }
  if (result.status === 'error') {
    console.log(`  error [${result.code}]: ${result.message}`)
    return
  }

  const header = result.columns.map((column) => column.label).join(' | ')
  console.log(`  ${header}`)
  for (const row of result.rows) {
    console.log(`  ${result.columns.map((column) => formatValue(row[column.ref])).join(' | ')}`)
  }
  if (result.rows.length === 0) console.log('  (no rows)')
  console.log(`  ontology ${result.ontologyVersion}`)
}

try {
  console.log('OntoAgent first slice: standalone @deepseek-ai/cordis application')
  console.log(`workspace: ${relative(repoRoot, workspaceDir)}`)

  console.log('\n[1] One-click ontology bootstrap from the live SQLite snapshot')
  const snapshot = ctx.source.snapshot()
  const { body, notes } = bootstrapOntology(snapshot, commerceHints)
  console.log(
    `  ${Object.keys(body.entities).length} entities, ${Object.keys(body.relations).length} relations, ${Object.keys(body.metrics).length} metrics`,
  )
  console.log(`  entities: ${Object.values(body.entities).map((entity) => entity.label).join(', ')}`)
  console.log(`  metrics: ${Object.values(body.metrics).map((metric) => `${metric.label} (${metric.name})`).join(', ')}`)
  if (notes.length > 0) console.log(`  review notes: ${notes.join(' ')}`)
  const first = ctx.ontology.publish(body, { reason: 'one-click bootstrap from commerce.sqlite' })
  console.log(`  published ${first.version} (${first.reason})`)

  console.log('\n[2] Ask questions through planner -> semantic compiler -> read-only SQLite')
  const questions = [
    '2024年各区域的订单金额',
    '2024年销量最高的3个商品',
    '2024年华东的订单金额',
    '2024年各区域的销售额',
  ]
  const results: AskResult[] = []
  for (const question of questions) {
    const result = await ctx.agent.ask(question)
    results.push(result)
    printResult(result)
  }

  const sample = results[2]
  if (sample?.status === 'answered') {
    console.log('\n  compiled SQL for the value-filter question:')
    console.log(sample.sql.split('\n').map((line) => `    ${line}`).join('\n'))
    console.log(`    params: ${JSON.stringify(sample.params)}`)
  }

  console.log('\n[3] Self-evolution: a failed question becomes a gated ontology change')
  const candidate = await ctx.evolution.evolve(
    { type: 'add-metric-synonym', metric: 'revenue', synonym: '销售额' },
    {
      reason: 'the sales overview question cannot ground the word 销售额',
      evidence: ['question:2024年各区域的销售额', 'eval:sales-overview'],
    },
  )
  console.log(`  candidate ${candidate.id}`)
  console.log(`  gate: ${candidate.before?.passed}/${candidate.before?.total} -> ${candidate.after?.passed}/${candidate.after?.total}`)
  console.log(`  improved: ${candidate.improvements.join(', ') || '(none)'}`)
  console.log(`  regressions: ${candidate.regressions.join(', ') || '(none)'}`)
  console.log(`  state: ${candidate.state}${candidate.promotedVersion ? ` -> ${candidate.promotedVersion}` : ''}`)

  const after = await ctx.agent.ask('2024年各区域的销售额')
  printResult(after)
  console.log(`\n[4] Ontology versions: ${ctx.ontology.listVersions().slice().reverse().join(' -> ')}`)
  console.log(`    active: ${ctx.ontology.requireCurrent().version}`)

  const ledger = new FileWorkspace(workspaceDir).readLedger()
  const counts = new Map<string, number>()
  for (const entry of ledger) counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1)
  console.log('\n[5] Append-only ledger')
  for (const [type, count] of counts) console.log(`  ${type}: ${count}`)
  console.log(`  ledger: ${relative(repoRoot, join(workspaceDir, 'ledger.jsonl'))}`)
} finally {
  await ctx.fiber.dispose()
}
