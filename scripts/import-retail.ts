import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { retailHints } from '../src/examples/retail.ts'
import { WorkspaceManager } from '../src/platform/workspaces.ts'

function argument(name: string): string | undefined {
  const prefix = `--${name}=`
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix))
  if (index < 0) return undefined
  const value = process.argv[index]
  if (value === undefined) return undefined
  if (value === `--${name}`) return process.argv[index + 1]
  return value.slice(prefix.length)
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = resolve(argument('data') ?? process.env.ONTOAGENT_DATA_DIR ?? join(repoRoot, '.ontoagent', 'platform'))
const sqlitePath = resolve(
  argument('sqlite') ??
    join(repoRoot, '.ontoagent-private', 'datasets', 'online-retail-ii', 'online-retail-ii-normalized.sqlite'),
)
const name = argument('name') ?? 'Online Retail II'

if (!existsSync(sqlitePath)) {
  console.error(`Missing normalized retail SQLite: ${sqlitePath}`)
  console.error('Build it from the official UCI archive first; see docs/measurements for the transformation.')
  process.exit(2)
}

const manager = new WorkspaceManager({
  dataDir,
  planner: new LexicalPlanner(),
  plannerInfo: { label: 'Retail dataset import' },
  maxSqliteBytes: 160 * 1024 * 1024,
})
await manager.initialize()
try {
  const existing = (await manager.list()).find((workspace) => workspace.name === name)
  let runtime = existing ? await manager.activate(existing.id) : undefined
  if (!runtime) {
    runtime = await manager.createFromSqlite({
      name,
      fileName: basename(sqlitePath),
      bytes: readFileSync(sqlitePath),
    })
    console.log(`Created workspace ${runtime.id} (${runtime.name})`)
  } else {
    console.log(`Using existing workspace ${runtime.id} (${runtime.name})`)
  }

  if (runtime.draft) {
    const { body, notes } = bootstrapOntology(runtime.ctx.source.snapshot(), retailHints)
    runtime.draft = { createdAt: new Date().toISOString(), notes: [...notes, 'Phase 4 retail hints applied.'], body }
    await manager.publishDraft()
    console.log(`Published curated retail ontology: ${Object.keys(body.entities).length} entities, ${Object.keys(body.relations).length} relations, ${Object.keys(body.metrics).length} metrics`)
  } else {
    console.log('Workspace already has a published ontology; left unchanged.')
  }
} finally {
  await manager.dispose()
}
