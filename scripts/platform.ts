import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LoadedHoldout } from '../src/domain/holdout.ts'
import type { Planner } from '../src/domain/query.ts'
import { deepSeekPlannerFromEnv, DEEPSEEK_PROMPT_VERSION } from '../src/adapters/deepseek-planner.ts'
import { loadHoldoutFile } from '../src/engine/holdout.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { startPlatformServer } from '../src/platform/server.ts'
import type { PlannerInfo } from '../src/platform/types.ts'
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
const envFile = join(repoRoot, '.env.local')
if (existsSync(envFile)) process.loadEnvFile(envFile)

const dataDir = resolve(
  argument('data') ?? process.env.ONTOAGENT_DATA_DIR ?? join(repoRoot, '.ontoagent', 'platform'),
)

const plannerChoice = argument('planner') ?? process.env.ONTOAGENT_PLANNER ?? 'auto'
let planner: Planner
let plannerInfo: PlannerInfo
if (plannerChoice !== 'lexical' && process.env.DEEPSEEK_API_KEY?.trim()) {
  planner = deepSeekPlannerFromEnv(process.env)
  const thinking = process.env.DEEPSEEK_THINKING === 'enabled' ? 'enabled' : 'disabled'
  plannerInfo = {
    label: 'DeepSeek',
    model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-v4-pro',
    grounding: process.env.DEEPSEEK_METRIC_GROUNDING === 'semantic' ? 'semantic' : 'strict',
    thinking,
    promptVersion: DEEPSEEK_PROMPT_VERSION,
  }
} else {
  planner = new LexicalPlanner()
  plannerInfo = { label: 'Lexical (offline)' }
}

const holdoutFile = argument('holdout-file') ?? process.env.ONTOAGENT_HOLDOUT_FILE
let holdout: LoadedHoldout | undefined
if (holdoutFile) {
  try {
    holdout = loadHoldoutFile(resolve(holdoutFile))
  } catch (error) {
    console.error(
      `Could not load the blind holdout: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }
  console.log(
    `Holdout: ${holdout.set.name} v${holdout.set.version}, ${holdout.set.cases.length} cases, sha256 ${holdout.sha256.slice(0, 16)}…`,
  )
}

const manager = new WorkspaceManager({
  dataDir,
  planner,
  plannerInfo,
  ...(holdout ? { holdout } : {}),
})
await manager.initialize()

const runtime = await startPlatformServer(manager, {
  host: '127.0.0.1',
  port: Number(argument('port') ?? process.env.PORT ?? 4320),
  staticDir: join(repoRoot, 'dist', 'web'),
  now: () => new Date().toISOString(),
})
const current = manager.current()
const currentOntology = current.ctx.ontology.current

console.log(`OntoAgent platform: ${runtime.url}`)
console.log(`  data: ${dataDir}`)
console.log(`  workspace: ${current.name} (${current.id})`)
console.log(`  source: ${current.sourceLabel}`)
console.log(`  ontology: ${currentOntology?.version ?? 'none'}${current.draft ? ' (draft awaiting review)' : ''}`)
console.log(`  planner: ${plannerInfo.label}${plannerInfo.model ? ` ${plannerInfo.model}` : ''}`)
console.log(`  workspaces: ${(await manager.list()).length}`)
if (!existsSync(join(repoRoot, 'dist', 'web', 'index.html'))) {
  console.log('  web UI is not built yet. Run pnpm web:build first.')
}

let stopping = false
async function shutdown(): Promise<void> {
  if (stopping) return
  stopping = true
  await runtime.close()
  await manager.dispose()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
